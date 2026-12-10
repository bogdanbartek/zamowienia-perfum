// Odczyt katalogu z pliku Excel (.xlsx) bez zewnętrznych bibliotek:
// xlsx to ZIP z plikami XML, rozpakowujemy go wbudowanym w przeglądarkę DecompressionStream.

// ---------- ZIP ----------
async function unzipEntries(buf){
  const dv=new DataView(buf),u8=new Uint8Array(buf);
  let eocd=-1;
  for(let i=buf.byteLength-22;i>=Math.max(0,buf.byteLength-65557);i--){if(dv.getUint32(i,true)===0x06054b50){eocd=i;break}}
  if(eocd<0)throw new Error('To nie jest plik xlsx (brak struktury ZIP).');
  const count=dv.getUint16(eocd+10,true);let p=dv.getUint32(eocd+16,true);
  const dec=new TextDecoder(),entries=new Map();
  for(let n=0;n<count;n++){
    if(dv.getUint32(p,true)!==0x02014b50)break;
    const method=dv.getUint16(p+10,true),csize=dv.getUint32(p+20,true);
    const nlen=dv.getUint16(p+28,true),elen=dv.getUint16(p+30,true),clen=dv.getUint16(p+32,true),off=dv.getUint32(p+42,true);
    const name=dec.decode(u8.subarray(p+46,p+46+nlen));
    entries.set(name.replace(/\\/g,'/').replace(/^\//,''),{method,csize,off});
    p+=46+nlen+elen+clen;
  }
  return {
    has:name=>entries.has(name),
    async text(name){
      const e=entries.get(name);if(!e)return null;
      const start=e.off+30+dv.getUint16(e.off+26,true)+dv.getUint16(e.off+28,true);
      const data=u8.subarray(start,start+e.csize);
      if(e.method===0)return dec.decode(data);
      if(e.method!==8)throw new Error('Nieobsługiwana kompresja w pliku xlsx.');
      return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    }
  };
}

// ---------- arkusze ----------
const xEls=(node,tag)=>[...node.getElementsByTagNameNS('*',tag)];
const xDoc=s=>new DOMParser().parseFromString(s,'application/xml');
const colIdx=ref=>{const m=/^([A-Z]+)/.exec(ref||'');if(!m)return -1;let n=0;for(const c of m[1])n=n*26+c.charCodeAt(0)-64;return n-1};
// tekst komórki/si bez fonetycznych dopisków (rPh)
const xText=el=>xEls(el,'t').filter(t=>!t.closest||!t.closest('rPh')).map(t=>t.textContent).join('');

// zwraca [{name, rows:[[tekst komórki, ...], ...]}, ...]
async function readXlsx(buf){
  const z=await unzipEntries(buf);
  const wbTxt=await z.text('xl/workbook.xml');
  if(!wbTxt)throw new Error('To nie jest plik xlsx. Zapisz arkusz w Excelu jako „Skoroszyt programu Excel (.xlsx)”.');
  const shared=[];const ssTxt=await z.text('xl/sharedStrings.xml');
  if(ssTxt)xEls(xDoc(ssTxt),'si').forEach(si=>shared.push(xText(si)));
  const rels=new Map();const relTxt=await z.text('xl/_rels/workbook.xml.rels');
  if(relTxt)xEls(xDoc(relTxt),'Relationship').forEach(r=>rels.set(r.getAttribute('Id'),r.getAttribute('Target')));
  const sheets=[];
  for(const s of xEls(xDoc(wbTxt),'sheet')){
    const rid=s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships','id')||s.getAttribute('r:id');
    let target=rels.get(rid);if(!target)continue;
    target=target.startsWith('/')?target.slice(1):'xl/'+target.replace(/^\.\//,'');
    const txt=await z.text(target);if(!txt)continue;
    const rows=[];
    xEls(xDoc(txt),'row').forEach((r,ri)=>{
      const row=[];let next=0;
      xEls(r,'c').forEach(c=>{
        let i=colIdx(c.getAttribute('r'));if(i<0)i=next;next=i+1;
        const t=c.getAttribute('t'),v=xEls(c,'v')[0];let val='';
        if(t==='s')val=v?shared[+v.textContent]||'':'';
        else if(t==='inlineStr'){const is=xEls(c,'is')[0];val=is?xText(is):''}
        else if(t==='b')val=v&&v.textContent==='1'?'TAK':'';
        else val=v?v.textContent:'';
        row[i]=val;
      });
      const rn=+r.getAttribute('r');rows[rn>0?rn-1:ri]=Array.from(row,x=>x==null?'':String(x));
    });
    sheets.push({name:s.getAttribute('name')||'',rows:Array.from(rows,x=>x||[])});
  }
  return sheets;
}

// ---------- wiersze -> katalog ----------
// Rozpoznaje kolumny po nagłówkach (Nazwa, Płeć, Tester, Sospiro, Dopłata, Marka).
// Bez nagłówków: nazwa to najdłuższy tekst w wierszu, a płeć i rodzaj biorą się z wierszy-sekcji
// (np. "DAMSKIE", "TESTERY MĘSKIE", "ZESTAWY") albo z nazwy arkusza.
function catalogFromSheets(sheets){
  const norm=s=>String(s==null?'':s).replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim();
  const up=s=>norm(s).toUpperCase();
  const yes=s=>{const u=up(s);return !!u&&!/^(0|NIE|N|NO|FALSE|FAŁSZ|FALSZ|-)$/.test(u)};
  const gOf=s=>{const u=up(s);if(!u)return null;
    if(/ZESTAW|^SET/.test(u))return 'Z';if(/UNI/.test(u))return 'U';
    if(/DAMSK|KOBIE|WOMAN|WOMEN|FEMALE|^D$|^K$/.test(u))return 'D';
    if(/MĘSK|MESK|MĘŻCZ|MEZCZ|^MAN|^MEN|^MALE|^M$/.test(u))return 'M';return null};
  // płeć zgadnięta z nazwy, gdy nie ma jej w pliku
  const gGuess=u=>/\b(WOMAN|WOMEN|FEMME|FEMALE|DONNA|LADY|HER)\b/.test(u)?'D':/\b(MAN|MEN|HOMME|UOMO|MALE|HIM)\b/.test(u)?'M':null;
  const H={name:/^(NAZWA|PRODUKT|PERFUM|TOWAR|ZAPACH|ARTYKU|NAME)/,g:/^(PŁEĆ|PLEC|RODZAJ|DLA KOGO|KATEGORIA|GENDER|SEKCJA)/,t:/TESTER/,p:/SOSPIRO|PROMO/,s:/^(DOPŁAT|DOPLAT|NARZUT)/,b:/^(MARKA|BRAND|PRODUCENT)/};
  const items=[],seen=new Set();let warehouse='',noG=0;const dropped=[];
  for(const sh of sheets){
    const rows=sh.rows.map(r=>r.map(norm));
    let col=null,start=0;
    for(let i=0;i<Math.min(rows.length,15)&&!col;i++){
      const r=rows[i].map(c=>c.toUpperCase());const ni=r.findIndex(c=>c&&c.length<40&&H.name.test(c));
      if(ni<0)continue;col={name:ni};
      for(const k of ['g','t','p','s','b']){const j=r.findIndex((c,x)=>x!==ni&&c&&c.length<40&&H[k].test(c));if(j>=0)col[k]=j}
      start=i+1;
    }
    // sekcja z nazwy arkusza (np. "Testery damskie")
    const su=up(sh.name);let gender=gOf(su),tester=/TESTER/.test(su);
    for(let i=start;i<rows.length;i++){
      const r=rows[i],cells=r.filter(Boolean);if(!cells.length)continue;
      const u0=cells.join(' ').toUpperCase();
      if(!warehouse){const m=u0.match(/(MAGAZYN\s+NR\.?\s*\d+)/);if(m)warehouse=m[1];}
      if(cells.length===1){let m;
        if((m=u0.match(/^(TESTERY\s+)?(DAMSKIE|MĘSKIE|MESKIE|UNISEX)$/))){tester=!!m[1];gender=m[2][0]==='D'?'D':m[2][0]==='U'?'U':'M';continue}
        if(/^ZESTAWY/.test(u0)){gender=/KREM/.test(u0)?'skip':'Z';tester=false;continue}
        if(/^MAGAZYN/.test(u0))continue;
      }
      let name=col?r[col.name]||'':cells.reduce((a,c)=>c.replace(/[^\p{L}]/gu,'').length>a.replace(/[^\p{L}]/gu,'').length?c:a,'');
      let U=name.toUpperCase();
      if(!name||/OBECNIE BRAK/.test(u0))continue;
      if(/DEZODORANT|TOREBKA|OPAKOWANIE|PROMOCJ|CENIE/.test(U)||(U.match(/[A-ZĄĆĘŁŃÓŚŹŻ]/g)||[]).length<6){dropped.push(name);continue}
      if(col&&col.b!=null&&r[col.b]&&!U.startsWith(up(r[col.b])+' ')){name=r[col.b]+' '+name;U=name.toUpperCase()}
      let g=col&&col.g!=null?gOf(r[col.g]):null,t=tester,p=false;
      const gT=col&&col.g!=null&&/TESTER/.test(up(r[col.g]));
      if(gT)t=true;else if(col&&col.t!=null&&r[col.t])t=yes(r[col.t]);
      if(col&&col.p!=null)p=yes(r[col.p]);
      if(!col){const rest=r.filter(c=>c&&c!==name).map(c=>c.toUpperCase());
        for(const c of rest){if(!g&&gOf(c)&&c.length<20)g=gOf(c);if(/^TESTERY?$/.test(c))t=true;if(/SOSPIRO|PROMO/.test(c))p=true}}
      if(/\bTESTER\b/.test(U)){t=true;name=norm(name.replace(/\bTESTER\b/i,' '));U=name.toUpperCase()}
      if(!g&&gender==='skip')continue;
      if(!g)g=gender;
      if(!g){g=gGuess(U)||'U';noG++}
      // dopłata: z kolumny albo z nazwy (+25 zł)
      let surcharge=0;const sm=U.match(/\+\s*(\d+)\s*Z[ŁL]/);
      if(sm)surcharge=+sm[1];else if(col&&col.s!=null){const n=parseFloat(String(r[col.s]).replace(',','.').replace(/[^\d.]/g,''));if(n>0)surcharge=Math.round(n)}
      const clean=norm(name.replace(/\+\s*\d+\s*z[łl]/i,' '));
      const raw=surcharge?clean+' +'+surcharge+'ZŁ':clean;
      const id=(t?'T:':'F:')+clean.toUpperCase();
      if(seen.has(id))continue;seen.add(id);
      items.push({id,raw,name:clean,g,t,p:!t&&p,s:surcharge});
    }
  }
  return {warehouse,items,dropped,noG};
}
