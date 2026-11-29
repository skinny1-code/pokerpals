// PokerPals eight-seat practice rules. Deterministic simulation, not a wagering RNG.
export function pokerEightGenre(){
 const MAX=8,START=1000,BB=10,TIME=900;
 const labels=["High card","Pair","Two pair","Three of a kind","Straight","Flush","Full house","Four of a kind","Straight flush"];
 function score(cs){const r=cs.map(c=>c%13+2).sort((a,b)=>b-a),u=[...new Set(r)],g=u.map(x=>[x,r.filter(y=>x===y).length]).sort((a,b)=>b[1]-a[1]||b[0]-a[0]),f=cs.every(c=>Math.floor(c/13)===Math.floor(cs[0]/13)),st=u.length===5?(r[0]-r[4]===4?r[0]:r.join(",")==="14,5,4,3,2"?5:0):0,v=g.map(x=>x[0]);let a;if(f&&st)a=[8,st];else if(g[0][1]===4)a=[7,...v];else if(g[0][1]===3&&g[1][1]===2)a=[6,...v];else if(f)a=[5,...r];else if(st)a=[4,st];else if(g[0][1]===3)a=[3,...v];else if(g[0][1]===2&&g[1][1]===2)a=[2,...v];else if(g[0][1]===2)a=[1,...v];else a=[0,...r];return a.concat(Array(6).fill(0)).slice(0,6).reduce((n,x)=>n*15+x,0)}
 function best(cs){let b=-1;for(let i=0;i<7;i++)for(let j=i+1;j<7;j++)b=Math.max(b,score(cs.filter((_,k)=>k!==i&&k!==j)));return b}
 function random(s){let x=s.rng|0;x^=x<<13;x^=x>>>17;x^=x<<5;s.rng=x|0;return(x>>>0)/4294967296}
 function shuffle(s){const d=Array.from({length:52},(_,i)=>i);for(let i=51;i>0;i--){const j=Math.floor(random(s)*(i+1));[d[i],d[j]]=[d[j],d[i]]}return d}
 const create=seed=>({rng:(seed|0)||1,seats:Array(MAX).fill(null),queue:[],stage:"waiting",hand:0,button:MAX-1,sb:null,bb:null,turn:null,rev:0,timer:0,board:[],deck:[],pot:0,bet:0,minRaise:BB,result:null,finished:0,activity:0});
 const bump=s=>{s.rev=(s.rev+1)&65535;s.activity++};
 const playing=s=>!["waiting","result"].includes(s.stage);
 const seated=s=>s.seats.filter(Boolean),members=s=>seated(s).filter(p=>p.inHand),live=s=>members(s).filter(p=>!p.folded),actionable=s=>live(s).filter(p=>p.stack>0);
 const byId=(s,id)=>id==null?undefined:seated(s).find(p=>p.id===id);
 const clockwise=(s,from,pred)=>{for(let i=1;i<=MAX;i++){const p=s.seats[(from+i)%MAX];if(p&&pred(p))return p}return null};
 function pay(s,p,n){if(!Number.isInteger(n)||n<0||n>p.stack)throw Error("invalid contribution");p.stack-=n;p.bet+=n;p.total+=n;s.pot+=n}
 function draw(s,n){s.deck.pop();for(let i=0;i<n;i++)s.board.push(s.deck.pop())}
 function settle(s,reason){
  const m=members(s),remaining=live(s),ranks=reason==="showdown"?remaining.map(p=>({seat:p.seat,score:best([...p.hole,...s.board])})):[];
  const levels=[...new Set(m.map(p=>p.total).filter(n=>n>0))].sort((a,b)=>a-b),payouts={},pots=[];let prev=0;
  const credit=(p,n)=>{p.stack+=n;payouts[p.seat]=(payouts[p.seat]||0)+n};
  for(const level of levels){
   const contributors=m.filter(p=>p.total>=level),amount=(level-prev)*contributors.length,eligible=contributors.filter(p=>!p.folded);let winners;
   if(contributors.length===1)winners=contributors;
   else if(!eligible.length){for(const p of contributors)credit(p,level-prev);pots.push({amount,eligible:[],winners:contributors.map(p=>p.seat),refund:true});prev=level;continue}
   else if(reason==="showdown"){const high=Math.max(...ranks.filter(r=>eligible.some(p=>p.seat===r.seat)).map(r=>r.score));winners=eligible.filter(p=>ranks.some(r=>r.seat===p.seat&&r.score===high))}
   else winners=eligible;
   winners.sort((a,b)=>(a.seat-s.button-1+MAX)%MAX-(b.seat-s.button-1+MAX)%MAX);
   const share=Math.floor(amount/winners.length),odd=amount%winners.length;
   winners.forEach((p,i)=>credit(p,share+(i<odd?1:0)));pots.push({amount,eligible:eligible.map(p=>p.seat),winners:winners.map(p=>p.seat),refund:contributors.length===1});prev=level
  }
  s.result={reason,pot:s.pot,payouts,pots,ranks:ranks.map(r=>({seat:r.seat,rank:labels[Math.floor(r.score/15**5)]}))};s.pot=0;s.turn=null;s.stage="result";s.finished++;for(const p of seated(s))p.ready=false;bump(s)
 }
 function runout(s){while(s.board.length<5)draw(s,s.board.length===0?3:1);settle(s,"showdown")}
 function need(s,p){return p.inHand&&!p.folded&&p.stack>0&&(p.acted===null||p.bet<s.bet)}
 function advance(s,from){
  if(live(s).length<=1){settle(s,live(s).length?"fold":"cancelled");return}
  const a=actionable(s);
  if(!a.length||(a.length===1&&a[0].bet>=s.bet)){runout(s);return}
  const n=clockwise(s,from,p=>need(s,p));
  if(n){s.turn=n.seat;s.timer=TIME;return}
  if(s.board.length===5){settle(s,"showdown");return}
  draw(s,s.board.length===0?3:1);s.stage=s.board.length===3?"flop":s.board.length===4?"turn":"river";
  for(const p of members(s)){p.bet=0;p.acted=null}s.bet=0;s.minRaise=BB;bump(s);advance(s,s.button)
 }
 function admit(s,id){const seat=s.seats.indexOf(null);if(seat<0){if(!s.queue.includes(id)&&s.queue.length<MAX)s.queue.push(id);return} s.seats[seat]={seat,id,stack:START,hole:[],inHand:false,folded:false,bet:0,total:0,acted:null,ready:false}}
 function cleanup(s){for(const p of seated(s))if(p.id===null)s.seats[p.seat]=null;while(s.queue.length&&s.seats.includes(null))admit(s,s.queue.shift())}
 function start(s){
  cleanup(s);const all=seated(s);if(all.length<2)return false;
  for(const p of all){if(p.stack===0)p.stack=START;p.hole=[];p.inHand=true;p.folded=false;p.bet=0;p.total=0;p.acted=null;p.ready=false}
  s.button=clockwise(s,s.button,p=>p.inHand).seat;s.hand++;s.stage="preflop";s.board=[];s.deck=shuffle(s);s.pot=0;s.result=null;s.minRaise=BB;
  const sb=all.length===2?s.seats[s.button]:clockwise(s,s.button,p=>p.inHand),bb=clockwise(s,sb.seat,p=>p.inHand);s.sb=sb.seat;s.bb=bb.seat;
  for(let j=0;j<2;j++){let from=s.button;for(let k=0;k<all.length;k++){const p=clockwise(s,from,p=>p.inHand);p.hole.push(s.deck.pop());from=p.seat}}
  pay(s,sb,Math.min(5,sb.stack));pay(s,bb,Math.min(BB,bb.stack));s.bet=BB;bump(s);advance(s,bb.seat);return true
 }
 function maybeStart(s){if(playing(s))return;cleanup(s);const ps=seated(s);if(ps.length>=2&&ps.every(p=>p.ready))start(s)}
 function legal(s,id){
  const p=byId(s,id);if(!p||s.turn!==p.seat||!playing(s))return null;
  const owed=Math.max(0,s.bet-p.bet),cap=p.bet+p.stack,opps=actionable(s).filter(x=>x!==p);
  const reopened=p.acted===null||s.bet-p.acted>=s.minRaise;
  return{owed,call:Math.min(p.stack,owed),cap,minRaiseTo:Math.min(s.bet+s.minRaise,cap),canRaise:opps.length>0&&reopened&&cap>s.bet}
 }
 function act(s,id,i){
  const p=byId(s,id);if(!p||i.c!==s.rev)return false;
  if(!playing(s)&&i.act===4){if(p.ready)return false;p.ready=true;maybeStart(s);return true}
  const l=legal(s,id);if(!l)return false;
  if(i.act===1){p.folded=true;p.acted=s.bet}
  else if(i.act===2){pay(s,p,l.call);p.acted=s.bet}
  else if(i.act===3){const t=i.a;if(!l.canRaise||!Number.isInteger(t)||t<l.minRaiseTo||t>l.cap)return false;const inc=t-s.bet;pay(s,p,t-p.bet);if(inc>=s.minRaise)s.minRaise=inc;s.bet=t;p.acted=t}
  else return false;
  bump(s);advance(s,p.seat);return true
 }
 function join(s,id){if(byId(s,id)||s.queue.includes(id))return;if(!playing(s))cleanup(s);admit(s,id);bump(s)}
 function leave(s,id){
  s.queue=s.queue.filter(x=>x!==id);const p=byId(s,id);if(!p)return;
  if(!playing(s)||!p.inHand){s.seats[p.seat]=null;cleanup(s);bump(s);maybeStart(s);return}
  p.id=null;p.ready=false;if(p.stack>0)p.folded=true;bump(s);
  if(s.turn===p.seat||live(s).length<=1||actionable(s).length<=1)advance(s,s.turn===p.seat?p.seat:(s.turn+MAX-1)%MAX)
 }
 function step(s){if(s.turn!==null&&--s.timer<=0){const p=s.seats[s.turn];if(!p||p.id===null)throw Error("invalid turn");const l=legal(s,p.id);act(s,p.id,{act:l.owed?1:2,c:s.rev})}}
 function view(s,id){return{stage:s.stage,hand:s.hand,turn:s.turn===null?null:s.seats[s.turn]?.id??null,turnSeat:s.turn,rev:s.rev,timer:Math.ceil(s.timer/30),board:[...s.board],pot:s.pot,bet:s.bet,players:seated(s).map(p=>({id:p.id,seat:p.seat,stack:p.stack,bet:p.bet,total:p.total,dealer:p.seat===s.button,smallBlind:p.seat===s.sb,bigBlind:p.seat===s.bb,folded:p.folded,inHand:p.inHand,ready:p.ready,cards:(id!=null&&p.id===id)||(s.result?.reason==="showdown"&&p.inHand&&!p.folded)?[...p.hole]:Array(p.hole.length).fill(null)})),legal:legal(s,id),result:s.result?JSON.parse(JSON.stringify(s.result)):null,ready:seated(s).filter(p=>p.ready).map(p=>p.id),queued:s.queue.includes(id)}}
 function bot(s,id){const l=legal(s,id),p=byId(s,id);return{mx:0,mz:0,cx:0,cz:0,act:!playing(s)&&p&&!p.ready?4:l?2:0,a:0,b:0,c:s.rev}}
 return{template:"cards",tickRate:30,endSeconds:3,infoEveryTicks:3,create,spawn:()=>({x:0,z:0}),moveAvatar(){},join,leave,act,step,outcome:()=>null,view,entities(){},bot,stats:s=>({kills:s.finished,wave:s.hand,level:s.hand,deaths:0,peakUnits:0,scorers:0,topScore:0}),activity:s=>s.activity,checks:r=>[{ok:r.stats.kills>0,line:"at least one completed poker hand"}],progress:r=>Math.min(1,r.stats.kills/3),score,best,legal}
}
export function selfTest(){
 const g=pokerEightGenre();let count=0;const ok=(v,m)=>{if(!v)throw Error(m);count++},go=(s,id,act,a=0)=>g.act(s,id,{act,a,c:s.rev}),turn=(s,act,a=0)=>go(s,s.seats[s.turn].id,act,a),chips=s=>s.seats.filter(Boolean).reduce((n,p)=>n+p.stack,0)+s.pot;
 function game(n,seed,stacks){const s=g.create(seed);for(let i=1;i<=n;i++){g.join(s,i);if(stacks)s.seats[i-1].stack=stacks[i-1]}for(let i=1;i<=n;i++)go(s,i,4);return s}
 const s=game(8,32);ok(s.turn===3&&s.sb===1&&s.bb===2&&s.pot===15,"eight seat blinds");ok(!go(s,1,2),"reject out of turn");ok(!turn(s,3,11),"reject underraise");for(let i=1;i<=8;i++){const v=g.view(s,i);ok(v.players.find(p=>p.id===i).cards.every(c=>c!==null),"own cards");ok(v.players.filter(p=>p.id!==i).every(p=>p.cards.every(c=>c===null)),"private cards");ok(!("deck" in v),"deck private")}ok(g.view(s,null).players.every(p=>p.cards.every(c=>c===null)),"spectator");
 let steps=0;while(s.stage!=="result"&&steps++<100){ok(turn(s,2),"check call");ok(chips(s)===8000,"conservation")}ok(s.board.length===5&&s.stage==="result","eight seat showdown");ok(new Set([...s.board,...s.seats.filter(Boolean).flatMap(p=>p.hole)]).size===21,"no duplicate");
 for(let i=1;i<=8;i++)go(s,i,4);ok(s.button===1&&s.hand===2,"rotate");
 const h=game(2,123);ok(h.button===0&&h.sb===0&&h.bb===1&&h.turn===0,"heads up");
 const a=game(3,91,[100,200,300]);ok(turn(a,3,100),"first all-in");ok(turn(a,3,200),"second all-in");ok(turn(a,2),"third calls");ok(a.stage==="result"&&chips(a)===600,"side pots conservation");ok(a.result.pots.length===2&&a.result.pots[0].amount===300&&a.result.pots[1].amount===200,"main and side amounts");ok(a.result.pots[1].eligible.length===2,"side pot eligibility");
 const f=game(8,2);for(let i=0;i<7;i++)turn(f,1);ok(f.stage==="result"&&f.result.reason==="fold","fold winner");ok(chips(f)===8000,"fold conservation");
 const j=game(3,3);g.join(j,4);ok(!j.seats[3].inHand&&j.seats[3].hole.length===0,"midhand join");g.leave(j,1);ok(j.seats[0].id===null&&j.seats[0].folded,"disconnect");while(j.stage!=="result")turn(j,2);ok(chips(j)===4000,"disconnect conserve");
 const t=game(4,4);for(let i=0;i<900;i++)g.step(t);ok(t.seats[3].folded,"timeout");
 const q=game(4,5,[1000,1000,15,1000]);ok(turn(q,2),"UTG calls");ok(turn(q,2),"dealer calls");ok(turn(q,2),"SB calls");ok(turn(q,3,15),"short BB all-in");ok(!g.legal(q,4).canRaise,"short raise does not reopen");
 for(let n=2;n<=8;n++)for(let seed=1;seed<=100;seed++){const x=game(n,seed);let k=0;while(x.stage!=="result"&&k++<200){const id=x.seats[x.turn].id,l=g.legal(x,id),z=(seed*17+k*31)%13;const action=z===0?1:z===1&&l.canRaise?3:2;ok(turn(x,action,l.minRaiseTo),"random legal action");ok(chips(x)===n*1000,"random chip conservation")}ok(x.stage==="result","random completion");const cards=[...x.board,...x.seats.filter(Boolean).flatMap(p=>p.hole)];ok(new Set(cards).size===cards.length,"random card uniqueness")}
 return count
}
