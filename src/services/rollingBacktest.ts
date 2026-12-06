// 滾動式回測模式（獨立模式，唔改預設 90/10 執行）：
// 2026-12-06 第27輪預覽版，Peter要求先推嚟睇，之後再提煉。
// 初始資金分90%供款滾動＋10%現有短期T；外部每月供款一路供下去
// （初始資金1.5%，以100萬計即15,000），每筆月供各自鎖五年、逐筆解鎖，
// 沽出只可沽已解鎖股。期末淨值扣外部供款以3%計嘅機會成本FV，
// 唔用續供扮收益。橫行／長跌22隻5000棒驗收未過兩組同正門檻：
// 細價去頭三約-80萬、大價去頭三約-145萬。訊號次日開市、單邊0.25%、碎股；
// 派息隱含喺調整價，冇逐次現金派息，高息港股誤差可以好大。
import { RawKline } from '../types/quant';
import { computeTrendTrack } from './trendTrack';
import { runSleeveBacktest, SleeveBacktestResult } from './sleeveBacktest';

export interface RollingLog {
  signalDate: string;
  date: string;
  side: 'BUY' | 'SELL';
  actionLabel: string;
  shares: number; // 今次成交股數
  price: number;
  reasonLabel: string;
  holdingAfter: number; // 成交後總持股數（滾動＋10%做T）
}

export interface RollingBacktestResult {
  stats: {
    totalReturn: number;
    finalFund: number; // 扣外部供款FV後調整期末
    rawFinalFund: number;
    contribExternal: number;
    contribFV: number;
    tFinalFund: number;
    lockedShares: number;
    unlockedShares: number;
    maxDrawdown: number;
    tradeCount: number;
    buyCount: number;
    sellCount: number;
    holdingShares: number;
    holdingValue: number;
    cash: number;
    reserve: number;
    tradingDays: number;
    startDate: string;
    endDate: string;
  };
  logs: RollingLog[];
}

const FEE = 0.0025;
type Bar = { date: string; o: number; h: number; l: number; c: number };
function ema(x:number[],n:number){const k=2/(n+1);let p=x[0];return x.map((v,i)=>{p=i?k*v+(1-k)*p:v;return p;});}
function sma(x:number[],n:number){const out=new Array(x.length).fill(x[0]);let s=0;for(let i=0;i<x.length;i++){s+=x[i];if(i>=n)s-=x[i-n];out[i]=s/Math.min(i+1,n);}return out;}
function indicators(bars:Bar[]){
 const c=bars.map(b=>b.c),n=c.length;
 const e12=ema(c,12),e26=ema(c,26),dif=c.map((_,i)=>e12[i]-e26[i]),dea=ema(dif,9),hist=dif.map((v,i)=>v-dea[i]);
 const rsi=new Array(n).fill(50);let ag=0,al=0;
 for(let i=1;i<n;i++){const ch=c[i]-c[i-1],g=Math.max(ch,0),l=Math.max(-ch,0);
  if(i<=14){ag+=g/14;al+=l/14;}else{ag=(ag*13+g)/14;al=(al*13+l)/14;}
  rsi[i]=al===0?(ag===0?50:100):100-100/(1+ag/al);}
 const pctB=new Array(n).fill(.5),ma20=sma(c,20),ma50=sma(c,50),ma200=sma(c,200);
 for(let i=19;i<n;i++){const w=c.slice(i-19,i+1),m=ma20[i],sd=Math.sqrt(w.reduce((a,b)=>a+(b-m)**2,0)/20),lo=m-2*sd,hi=m+2*sd;pctB[i]=hi>lo?(c[i]-lo)/(hi-lo):.5;}
 const band=computeTrendTrack(bars as RawKline[]);
 const scores=(rl:number,rh:number,pl:number,ph:number)=>{
  const low=new Array(n).fill(0),high=new Array(n).fill(0);
  for(let i=1;i<n;i++){
   low[i]=(rsi[i]<=rl?1:0)+(hist[i]<0&&hist[i]>hist[i-1]?1:0)+(pctB[i]<=pl?1:0)+(band[i].zone==='weak'?1:0);
   high[i]=(rsi[i]>=rh?1:0)+(hist[i]>0&&hist[i]<hist[i-1]?1:0)+(pctB[i]>=ph?1:0)+(band[i].zone==='strong'?1:0);
  }
  return {low,high};
 };
 const atrPct=new Array(n).fill(.02),vol60=new Array(n).fill(.3),rangePos=new Array(n).fill(.5),dd252=new Array(n).fill(0),slope200=new Array(n).fill(0),ret60=new Array(n).fill(0),ret252=new Array(n).fill(0);
 for(let i=1;i<n;i++){const tr=Math.max(bars[i].h-bars[i].l,Math.abs(bars[i].h-c[i-1]),Math.abs(bars[i].l-c[i-1]));atrPct[i]=i<14?tr/c[i]:(atrPct[i-1]*13+tr/c[i])/14;}
 for(let i=0;i<n;i++){const a=Math.max(0,i-59),rets=[];for(let j=a+1;j<=i;j++)rets.push(Math.log(c[j]/c[j-1]));const m=rets.reduce((x,y)=>x+y,0)/Math.max(1,rets.length);vol60[i]=Math.sqrt(rets.reduce((x,y)=>x+(y-m)**2,0)/Math.max(1,rets.length))*Math.sqrt(252);
  const w=bars.slice(Math.max(0,i-251),i+1),hi=Math.max(...w.map(b=>b.h)),lo=Math.min(...w.map(b=>b.l));rangePos[i]=hi>lo?(c[i]-lo)/(hi-lo):.5;dd252[i]=hi>0?c[i]/hi-1:0;
  slope200[i]=i>=60&&ma200[i-60]>0?ma200[i]/ma200[i-60]-1:0;ret60[i]=i>=60?c[i]/c[i-60]-1:0;ret252[i]=i>=252?c[i]/c[i-252]-1:0;}
 return {rsi,hist,pctB,band,ma50,ma200,atrPct,vol60,rangePos,dd252,slope200,ret60,ret252,scores,avg3:sma(c,756),avg5:sma(c,1260),avg10:sma(c,2520)};
}

// 第27輪最佳參數（研究 position-rolling-refine27-lotlock-t-2026-12-06）
const P={
 highNeed:4,lowNeed:4,sellFrac:.5,profit:.15,discount:.08,reinvestFrac:1,cooldown:0,reservePct:.5,
 rsiLow:25,rsiHigh:75,pctLow:.4,pctHigh:.7,buySpacing:.08,profitTake:1,sellGate:.15,scoreSell:1,
 coreFloor:.2,targetRange:.5,rebalanceBand:.2,volCap:.3,rebuyBoost:2,sellExcessOnly:1,
 downSellScale:2.5,targetBuyFrac:1,severeDown:.5,monthlyBuyFrac:.35,monthlyGate:2,reinvestLock:0,
};
const PROD_OPTS={sameDayCloseBuy:true,bullDipGate:'vol085',confMode:'atRsiBuy-A+bkNoVCP',bkExit:'max90',gsptD70:true,qdbTp15:true,wtCoreHalf:true,idnrCoreHalf:true,uoCoreHalf:true,ergCoreHalf:true,skewCoreHalf:true,nkurtT:true,chanCoreHalf:true,bopCoreHalf:true,ndurCoreHalf:true,ppoCoreHalf:true,gbCoreProtect:true,guppyCoreHalf:true,updayCoreHalf:true,kratioCoreHalf:true,kernelCoreHalf:true,condNew4Frac:true,tGivebackExit:true} as const;
function addYears(date:string,y:number){const d=new Date(date+'T00:00:00Z');d.setUTCFullYear(d.getUTCFullYear()+y);return d.toISOString().slice(0,10);}

type EventLog=RollingLog&{source:'ROLLING'|'T';ownHoldingAfter:number;order:number};

export function runRollingBacktest(barsIn: RawKline[], fund = 1_000_000, sleeveIn?: SleeveBacktestResult | null): RollingBacktestResult | null {
 const bars:Bar[] = barsIn.filter(b => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
 if (bars.length < 80) return null;
 const INIT = fund > 0 ? fund : 1_000_000;
 const ROLL_INIT = INIT * .9;
 const monthly = INIT * .015;
 const sleeve = sleeveIn ?? runSleeveBacktest(barsIn, INIT, PROD_OPTS as any);
 const tFinal = sleeve.stats.tFinalEquity;
 const tLogs = sleeve.logs.filter(l=>l.sleeve==='T');
 const tHoldingFinal = sleeve.readout?.tHoldingShares ?? (tLogs.length?tLogs[tLogs.length-1].holdingAfter:0);
 const ind = indicators(bars);
 const sc = ind.scores(P.rsiLow,P.rsiHigh,P.pctLow,P.pctHigh);
 let cash=ROLL_INIT,reserve=0,shares=0,unlockedShares=0;
 let contribExternal=0,contribFV=0,contribCount=0;
 const finalDate=new Date(bars[bars.length-1].date+'T00:00:00Z');
 let first5Cost=0,first5Shares=0,costBasis=0,lastTrade=-999,lastBuyPrice=0;
 let firstSell=false,pending:any=null,lastSellPrice=0;
 const firstUnlockStr=addYears(bars[0].date,5);
 type Lot={unlock:string;shares:number};const lots:Lot[]=[];let lotPtr=0;
 const addLot=(date:string,qty:number,lock:boolean)=>{
   if(qty<=0)return;
   if(!lock){unlockedShares+=qty;return;}
   lots.push({unlock:addYears(date,5),shares:qty});
 };
 const unlockTo=(date:string)=>{while(lotPtr<lots.length&&lots[lotPtr].unlock<=date){unlockedShares+=lots[lotPtr].shares;lotPtr++;}};
 const events:EventLog[]=[];
 type DustLog=EventLog&{firstDate:string;count:number;weightedPrice:number};
 let dustLog:DustLog|null=null;
 const flushDustLog=()=>{
   if(!dustLog)return;
   const {firstDate,count,weightedPrice,...log}=dustLog;
   events.push({...log,price:log.shares>0?weightedPrice/log.shares:log.price,
     reasonLabel:`${firstDate}至${log.date}多次少過1股碎股${log.side==='SELL'?'沽出':'買入'}聚合入帳（共${count}次）`});
   dustLog=null;
 };
 const addLog=(signalDate:string,date:string,side:'BUY'|'SELL',actionLabel:string,qty:number,price:number,reasonLabel:string)=>{
   if(qty>=1){flushDustLog();events.push({signalDate,date,side,actionLabel,shares:qty,price,reasonLabel,holdingAfter:shares,ownHoldingAfter:shares,source:'ROLLING',order:0});return;}
   if(qty<=0)return;
   if(dustLog&&dustLog.side!==side)flushDustLog();
   if(!dustLog)dustLog={signalDate,date,firstDate:date,side,
     actionLabel:side==='SELL'?'塵埃沽出（聚合）':'塵埃買入（聚合）',
     shares:0,price,reasonLabel:'',holdingAfter:shares,ownHoldingAfter:shares,source:'ROLLING',order:0,count:0,weightedPrice:0};
   dustLog.date=date;dustLog.shares+=qty;dustLog.weightedPrice+=qty*price;
   dustLog.holdingAfter=shares;dustLog.ownHoldingAfter=shares;dustLog.count++;
 };
 const buy=(amt:number,price:number,date:string,fromReserve=false,lock=true)=>{
   const avail=fromReserve?reserve:cash;const spend=Math.min(avail,amt);
   const qty=spend/(price*(1+FEE));if(qty<=0)return 0;
   const cost=qty*price*(1+FEE);
   if(fromReserve)reserve-=cost;else cash-=cost;
   costBasis=(costBasis*shares+qty*price)/(shares+qty);shares+=qty;lastBuyPrice=price;
   addLot(date,qty,lock);
   if(date<firstUnlockStr){first5Cost+=qty*price;first5Shares+=qty;}
   return qty;
 };

 // 10%做T權益曲線只用作回撤近似；期末值同帳本直接用現有T袖結果。
 const tEventsByDate=new Map<string,typeof tLogs>();
 for(const l of tLogs){const a=tEventsByDate.get(l.date)??[];a.push(l);tEventsByDate.set(l.date,a);}
 let tCash=INIT*.1,tShares=0;
 let peakEquity=INIT,maxDrawdown=0;
 let curMonth='';
 for(let i=0;i<bars.length;i++){const b=bars[i];unlockTo(b.date);
  const month=b.date.slice(0,7);const isMonthStart=month!==curMonth;curMonth=month;
  if(isMonthStart){
    contribExternal+=monthly;
    const yrs=Math.max(0,(finalDate.getTime()-new Date(b.date+'T00:00:00Z').getTime())/(365.25*86400000));
    contribFV+=monthly*Math.pow(1.03,yrs);cash+=monthly;contribCount++;
    let defer=false;
    if(i>252){
      const high=ind.rangePos[i-1]>.8||bars[i-1].c>ind.avg5[i-1]*1.1;
      defer=P.monthlyGate===2&&high;
    }
    const amt=defer?0:monthly*P.monthlyBuyFrac;
    if(amt>0){
      const qty=buy(amt,b.o,b.date,false,true);
      if(qty>0)addLog(b.date,b.date,'BUY','月供買入',qty,b.o,'每月供款一路供・今次買35%・逐筆鎖五年');
    }
  }
  if(pending){
    if(pending.type==='SELL'&&unlockedShares>0){
      let frac=pending.frac;const tot=cash+reserve+shares*b.o;
      if(P.coreFloor>0&&shares*b.o>0){
        const maxSellShares=Math.max(0,shares-P.coreFloor*tot/b.o);
        frac=Math.min(frac,unlockedShares>0?maxSellShares/unlockedShares:0);
      }
      const qty=Math.min(unlockedShares,unlockedShares*frac);const proceeds=qty*b.o*(1-FEE);
      shares-=qty;unlockedShares-=qty;lastTrade=i;firstSell=true;lastSellPrice=b.o;
      reserve+=proceeds*P.reservePct;cash+=proceeds*(1-P.reservePct);
      if(shares<=1e-12){shares=0;unlockedShares=0;costBasis=0;}
      if(qty>0)addLog(pending.signalDate??b.date,b.date,'SELL','分段沽出',qty,b.o,pending.reason??'分段沽出（只沽已解鎖股）');
    }else if(pending.type==='REINVEST'&&reserve>0){
      const qty=buy(reserve*pending.frac,b.o,b.date,true,P.reinvestLock===1);
      if(qty>0){lastTrade=i;addLog(pending.signalDate??b.date,b.date,'BUY','再投入買入',qty,b.o,pending.reason??'再投入買入');}
    }else if(pending.type==='BUY'&&cash>0){
      const qty=buy(Math.min(cash,pending.amt),b.o,b.date,false,P.reinvestLock===1);
      if(qty>0){lastTrade=i;addLog(pending.signalDate??b.date,b.date,'BUY','低位買入',qty,b.o,pending.reason??'低位買入');}
    }else if(pending.type==='BUYALL'){
      let amt=pending.amt;const q1=buy(Math.min(reserve,amt),b.o,b.date,true,P.reinvestLock===1);amt-=q1*b.o*(1+FEE);
      const q2=amt>0?buy(Math.min(cash,amt),b.o,b.date,false,P.reinvestLock===1):0;
      if(q1+q2>0){lastTrade=i;addLog(pending.signalDate??b.date,b.date,'BUY','目標倉位買入',q1+q2,b.o,pending.reason??'目標倉位買入');}
    }
    pending=null;
  }
  for(const l of tEventsByDate.get(b.date)??[]){
    if(l.side==='BUY'){tCash-=l.shares*l.price*(1+FEE);tShares=l.holdingAfter;}
    else{tCash+=l.shares*l.price*(1-FEE);tShares=l.holdingAfter;}
  }
  const equityNow=cash+reserve+shares*b.c+tCash+tShares*b.c;
  if(equityNow>peakEquity)peakEquity=equityNow;
  if(peakEquity>0)maxDrawdown=Math.max(maxDrawdown,(peakEquity-equityNow)/peakEquity*100);
  if(b.date<firstUnlockStr||i<60||i===bars.length-1)continue;
  const lockAvg=first5Shares>0?first5Cost/first5Shares:0;if(lockAvg<=0)continue;
  const ref=(lockAvg+(costBasis>0?costBasis:lockAvg))/2;
  const sellGateOk=lastSellPrice===0||b.c<lastSellPrice*(1-P.sellGate);
  const spacingOk=lastBuyPrice===0||b.c<lastBuyPrice*(1-P.buySpacing);
  const uptrend=b.c>ind.ma200[i]&&ind.ma200[i]>ind.ma200[Math.max(0,i-20)];
  const downtrend=b.c<ind.ma200[i]&&ind.ma200[i]<ind.ma200[Math.max(0,i-20)];
  const regime=uptrend?'up':downtrend?'down':'range';
  let target=regime==='range'?P.targetRange:-1;
  if(target>=0)target*=Math.min(1,P.volCap/Math.max(.05,ind.vol60[i]));
  const equity=cash+reserve+shares*b.c,weight=equity>0?shares*b.c/equity:0;
  const buyBlocked=P.severeDown>0&&(ind.dd252[i]<-P.severeDown||b.c<ind.ma200[i]*(1-P.severeDown));
  if(i-lastTrade>=P.cooldown&&unlockedShares>0&&b.c>ref*(1+P.profitTake)){
    pending={type:'SELL',frac:P.sellFrac,signalDate:b.date,reason:'升逾參考均價，分段沽已解鎖股'};
  }else if(i-lastTrade>=P.cooldown&&unlockedShares>0&&sc.high[i]>=P.highNeed&&b.c>ref*(1+P.profit)&&b.c>lockAvg){
    let frac=P.sellFrac;
    if(P.sellExcessOnly===1&&target>=0&&weight>0)frac=Math.min(frac,Math.max(0,(weight-target)/Math.max(weight,1e-9))*(shares/Math.max(unlockedShares,1e-9)));
    if(P.scoreSell===1)frac*=sc.high[i]/4;
    if(downtrend)frac*=P.downSellScale;
    pending={type:'SELL',frac:Math.min(1,frac),signalDate:b.date,reason:'四指標高位合一，只沽已解鎖股'};
  }else if(!buyBlocked&&target>=0&&cash+reserve>100&&weight<target-P.rebalanceBand&&isMonthStart&&sellGateOk){
    pending={type:'BUYALL',amt:Math.min(cash+reserve,(target-weight)*equity*P.rebuyBoost*P.targetBuyFrac),signalDate:b.date,reason:'橫行走勢目標倉位買入'};
  }else if(!buyBlocked&&i-lastTrade>=P.cooldown&&reserve>100&&sellGateOk&&b.c<ref*(1-P.discount)&&sc.low[i]>=P.lowNeed&&spacingOk){
    pending={type:'REINVEST',frac:Math.min(1,P.reinvestFrac*P.rebuyBoost),signalDate:b.date,reason:'四指標低位，沽出錢再投入'};
  }else if(!buyBlocked&&i-lastTrade>=P.cooldown&&cash>100&&sellGateOk&&spacingOk&&(
      (firstSell&&b.c<ref&&sc.low[i]>=P.lowNeed)||isMonthStart)){
    const eq=cash+reserve+shares*b.c;
    pending={type:'BUY',amt:Math.min(cash,eq*.35*P.rebuyBoost),signalDate:b.date,reason:'閒置現金分注買入'};
  }
 }
 flushDustLog();
 for(const l of tLogs){
   events.push({signalDate:l.signalDate,date:l.date,side:l.side,
     actionLabel:`10%做T｜${l.sleeveLabel}${l.actionLabel}`,shares:l.shares,price:l.price,
     reasonLabel:l.reasonLabel,holdingAfter:l.holdingAfter,ownHoldingAfter:l.holdingAfter,source:'T',order:1});
 }
 events.sort((a,b)=>a.date.localeCompare(b.date)||a.order-b.order);
 let rollingHolding=0,tHolding=0;
 const logs:RollingLog[]=events.map(e=>{
   if(e.source==='ROLLING')rollingHolding=e.ownHoldingAfter;else tHolding=e.ownHoldingAfter;
   const {source:_,ownHoldingAfter:__,order:___,...log}=e;
   return {...log,holdingAfter:rollingHolding+tHolding};
 });
 const rollingRaw=cash+reserve+shares*bars[bars.length-1].c;
 const rawFinalFund=rollingRaw+tFinal;
 const finalFund=rawFinalFund-contribFV;
 const holdingShares=shares+tHoldingFinal;
 const holdingValue=holdingShares*bars[bars.length-1].c;
 const tCashFinal=tFinal-tHoldingFinal*bars[bars.length-1].c;
 const buyCount=logs.filter(log=>log.side==='BUY').length;
 const sellCount=logs.filter(log=>log.side==='SELL').length;
 return {stats:{
   totalReturn:(finalFund/INIT-1)*100,finalFund,rawFinalFund,contribExternal,contribFV,
   tFinalFund:tFinal,lockedShares:shares-unlockedShares,unlockedShares,maxDrawdown,
   tradeCount:logs.length,buyCount,sellCount,holdingShares,holdingValue,
   cash:cash+tCashFinal,reserve,tradingDays:bars.length,
   startDate:bars[0].date,endDate:bars[bars.length-1].date},logs};
}
