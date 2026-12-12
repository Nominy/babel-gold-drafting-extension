import type { PanelRow, Suggestion } from './proof-panel';
import { balanced, orderedRows } from './draft-proofreading';
import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';

const tokens=(text:string)=>text.replace(/<[^<>]*>|\[[^\[\]]*\]|\{[^{}]*\}/gu,' ')
  .toLowerCase().replace(/ё/gu,'е').match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu)??[];

// Keep the lower confidence threshold for genuine language edits. An unrelated
// English word elsewhere in a Russian row should not authorize an ASR rewrite.
export function changesLanguage(before:string,after:string) {
  const spans=(s:string)=>JSON.stringify(s.match(/<иностранная-речь(?:="[A-Z]{2}")?>[\s\S]*?<\/иностранная-речь>/gu)??[]);
  const latin=(s:string)=>tokens(s).filter(w=>/[a-z]/i.test(w)).join(' ');
  return spans(before)!==spans(after)||latin(before)!==latin(after);
}

export function sameWords(a:string,b:string) {
  return tokens(a).join(' ')===tokens(b).join(' ');
}

// Use disagreements as listening cues only. A single Latin token could be
// a name, and a word-timing transcript may cover part of an adjacent row.
export function rankedReviewSpots(rows:L0DraftRow[], context:PanelRow[]) {
  const issues:{index:number;seconds:number;reason:string;priority:number}[]=[];
  const sorted=orderedRows(rows);
  // Compare language treatment within this draft only. A speaker may use
  // the same word in two languages, so this is never an automatic rewrite.
  const uses=new Map<string,Set<string>>();
  const spans=sorted.map(({text})=>{
    let lang='';
    const words:{word:string;lang:string}[]=[];
    for(const part of text.replace(/\[[^\[\]]*\]|\{[^{}]*\}/gu,' ').split(/(<\/?иностранная-речь[^>]*>)/u)){
      if(part.startsWith('<иностранная-речь'))lang=part.match(/"([A-Z]{2})"/u)?.[1]??'?';
      else if(part==='</иностранная-речь>')lang='';
      else for(const word of tokens(part)){
        words.push({word,lang});
        if(!/[a-z]{2}/i.test(word))continue;
        const codes=uses.get(word)??new Set<string>();
        codes.add(lang);
        uses.set(word,codes);
      }
    }
    return words;
  });
  for (const [index,row] of sorted.entries()){
    const side=context[index];
    if(!side)continue;
    const text=row.text;
    const latinMiss=/<иностранная-речь="EN">[^<]*[а-яё]/iu.test(text);
    const marked=/иностранная-речь/iu.test(text);
    const removed=!marked&&/иностранная-речь/iu.test(side.text);
    const plain=text.replace(/<иностранная-речь(?:="[A-Z]{2}")?>[\s\S]*?<\/иностранная-речь>/gu,' ');
    const unmarked=tokens(plain).some(w=>/[a-z]{2,}/i.test(w));
    const phrase=unmarked&&/[a-z]{2,}\s+[a-z]{2,}/i.test(plain);
    const present=new Set(tokens(text));
    const disputes=[side.ctc,side.babel,side.text].filter(s=>
      tokens(s).some(w=>/[a-z]{3,}/i.test(w)&&!present.has(w))).length;
    const missing=Math.min(tokens(side.ctc).length,tokens(side.babel).length)-tokens(text).length;
    const invalid=!balanced(text);
    const languageCheck=spans[index].some(({word,lang})=>
      (lang!==''&&lang!=='EN')||(uses.get(word)?.size??0)>1);
    const multiword=spans[index].filter(w=>w.lang).length>=2;
    const priority=invalid?12:latinMiss?10:languageCheck?8:missing>=5?5:
      Math.max(multiword?4:0,2*disputes+Number(unmarked)+Number(phrase)+Number(removed));
    if(!priority)continue;
    const reason=invalid?'markup':latinMiss?'English spelling':languageCheck?'language tag':
      missing>=5?'possible omission':disputes?'foreign spelling':multiword?'foreign phrase':'language switch';
    issues.push({index,seconds:Math.floor(row.startSeconds),reason,priority});
  }
  return issues.sort((a,b)=>b.priority-a.priority||a.index-b.index);
}

// Represent substitutions and insertions separately. Merely finding a common
// word somewhere else in a long utterance is not confirmation of the edit.
function differences(base:string[], words:string[]):Set<string> {
  const d=Array.from({length:base.length+1},()=>new Uint16Array(words.length+1));
  for(let i=0;i<=base.length;i++)d[i][0]=i;
  for(let j=0;j<=words.length;j++)d[0][j]=j;
  for(let i=1;i<=base.length;i++)for(let j=1;j<=words.length;j++){
    d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+Number(base[i-1]!==words[j-1]));
  }
  const edits=new Set<string>();
  let i=base.length,j=words.length;
  while(i||j){
    if(i&&j&&d[i][j]===d[i-1][j-1]+Number(base[i-1]!==words[j-1])){
      if(base[i-1]!==words[j-1])edits.add(i+'='+words[j-1]);
      i--;j--;
    }else if(i&&d[i][j]===d[i-1][j]+1){
      edits.add(i+'=');
      i--;
    }else{
      const end=j;
      do {j--;} while(j&&d[i][j]===d[i][j-1]+1);
      edits.add(i+'+'+words.slice(j,end).join(' '));
    }
  }
  return edits;
}

export function supported(row:PanelRow, text:string) {
  const base=tokens(row.text),candidate=tokens(text);
  if (!base.length||!candidate.length||Math.max(base.length,candidate.length)>400)return false;
  const changes=differences(base,candidate);
  if (!changes.size) return false;
  return [row.ctc,row.babel].some(side=>{
    const alt=tokens(side);
    if (!alt.length||alt.length>500)return false;
    const evidence=differences(base,alt);
    return [...changes].every(edit=>evidence.has(edit));
  });
}

// The independent recognizer separates beats in long runs. Only restore
// spaces if that count is present. Never change protected annotations.
export function repeatedWords(text:string, side:string) {
  const other=tokens(side).join(' ');
  return text.replace(/<[^<>]*>|\[[^\[\]]*\]|\{[^{}]*\}|(?<![\p{L}-])([Дд]а(?:-да){3,})(?![\p{L}-])/gu,
    (match,run:string|undefined)=>{
      if(!run)return match;
      const parts=run.toLowerCase().split('-');
      if(!(' '+other+' ').includes(' '+parts.join(' ')+' '))return match;
      return run.replace(/-/g,'- ');
    });
}

// A speaker may quote a term and then repeat it while explaining its meaning.
// Learn the spelling from one already marked switch in this row alone. Never
// propagate a glossary entry globally or rewrite a Russian inflected form.
export function restoreEchoes(before:string, after:string) {
  const span=/<иностранная-речь="EN">\s+([^<>]+?)\s+<\/иностранная-речь>/gu;
  const source=[...before.matchAll(span)], corrected=[...after.matchAll(span)];
  if(source.length!==1||corrected.length!==1||!balanced(after))return after;
  if(before.replace(source[0][0],corrected[0][0])!==after)return after;
  const from=source[0][1].trim().toLowerCase(), to=corrected[0][1].trim();
  if(!/^[а-яё]{4,}$/u.test(from)||!/^[a-z][a-z']{2,}$/i.test(to)||!/[a-z]/.test(to))return after;
  const plain=after.replace(/<[^<>]+>|\[[^\[\]]*\]|\{[^{}]*\}/gu,' ');
  if(!/(?:выражени|перевод|означа|по-английски|произноси|произношени|сокращени|это слово)/iu.test(plain))return after;
  const tail=corrected[0].index!+corrected[0][0].length;
  // Stop at the next annotation, including nested or protected content.
  const nearby=after.slice(tail).split(/[<\[{]/u,1)[0];
  return after.slice(0,tail)+nearby.replace(/[\p{L}\p{N}-]+/gu,
    (word,offset)=>{
      if(offset>100||word.toLowerCase()!==from||word===word.toUpperCase())return word;
      const latin=/^\p{Lu}/u.test(word)?to[0].toUpperCase()+to.slice(1):to;
      return '<иностранная-речь="EN"> '+latin+' </иностранная-речь>';
    })+after.slice(tail+nearby.length);
}

export function screenPanel(rows:PanelRow[], language:Suggestion[], choices:Suggestion[], echoes=true){
  const checked=new Map(choices.map(x=>[x.row,x]));
  const primary=new Map(language.map(x=>[x.row,x.text]));
  const patches:Pick<Suggestion,'row'|'text'>[]=[];
  for(const row of rows){
    const proposal=checked.get(row.row);
    const keep=proposal&&(primary.get(row.row)===proposal.text||
      supported(row,proposal.text)||proposal.text.includes('<иностранная-речь=')||
      !balanced(row.text));
    const original=keep?proposal.text:row.text;
    const text=repeatedWords(echoes?restoreEchoes(row.text,original):original,row.babel);
    if(text===row.text)continue;
    patches.push({row:row.row,text});
  }
  return patches;
}
