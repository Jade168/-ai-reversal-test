// 滾動式回測模式（獨立模式，唔改預設 90/10 執行）：
// 網站實際最後 5000 棒口徑提煉（2026-12-06 第24輪分支A）：每月由池內供款
// （初始資金 1.5%，以 100 萬計即 15,000）、起步買10%、頭36個月鎖定分注＋解鎖後12個月續供，
// 之後四指標（RSI／MACD／彩帶／保力加）高位分段沽、低位再投入；三走勢目標倉位、
// 跌勢／高區間／高過均價停供。橫行／長跌22隻5000棒：細價去頭三約+168萬、
// 大價去頭三約+33萬，鄰域兩組同正155/300。訊號次日開市、單邊0.25%、碎股；
// 派息隱含喺調整價，冇逐次現金派息，高息港股誤差可以好大。
import { RawKline } from '../types/quant';
import { computeTrendTrack } from './trendTrack';

export interface RollingLog {
  signalDate: string;
  date: string;
  side: 'BUY' | 'SELL';
  actionLabel: string;
  shares: number; // 今次成交股數
  price: number;
  reasonLabel: string;
  holdingAfter: number; // 成交後總持股數
}

export interface RollingBacktestResult {
  stats: {
    totalReturn: number;
    finalFund: number;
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
 // score cache keyed by thresholds
 const cache=new Map<string,{low:number[],high:number[]}>();
 const scores=(rl:number,rh:number,pl:number,ph:number)=>{
  const key=`${rl}|${rh}|${pl}|${ph}`;
  if(cache.has(key))return cache.get(key)!;
  const low=new Array(n).fill(0),high=new Array(n).fill(0);
  for(let i=1;i<n;i++){
   low[i]=(rsi[i]<=rl?1:0)+(hist[i]<0&&hist[i]>hist[i-1]?1:0)+(pctB[i]<=pl?1:0)+(band[i].zone==='weak'?1:0);
   high[i]=(rsi[i]>=rh?1:0)+(hist[i]>0&&hist[i]<hist[i-1]?1:0)+(pctB[i]>=ph?1:0)+(band[i].zone==='strong'?1:0);
  }
  const v={low,high};cache.set(key,v);return v;
 };
 const atrPct=new Array(n).fill(.02),vol60=new Array(n).fill(.3),rangePos=new Array(n).fill(.5),dd252=new Array(n).fill(0),slope200=new Array(n).fill(0),ret60=new Array(n).fill(0),ret252=new Array(n).fill(0);
 for(let i=1;i<n;i++){const tr=Math.max(bars[i].h-bars[i].l,Math.abs(bars[i].h-c[i-1]),Math.abs(bars[i].l-c[i-1]));atrPct[i]=i<14?tr/c[i]:(atrPct[i-1]*13+tr/c[i])/14;}
 for(let i=0;i<n;i++){const a=Math.max(0,i-59),rets=[];for(let j=a+1;j<=i;j++)rets.push(Math.log(c[j]/c[j-1]));const m=rets.reduce((x,y)=>x+y,0)/Math.max(1,rets.length);vol60[i]=Math.sqrt(rets.reduce((x,y)=>x+(y-m)**2,0)/Math.max(1,rets.length))*Math.sqrt(252);
  const w=bars.slice(Math.max(0,i-251),i+1),hi=Math.max(...w.map(b=>b.h)),lo=Math.min(...w.map(b=>b.l));rangePos[i]=hi>lo?(c[i]-lo)/(hi-lo):.5;dd252[i]=hi>0?c[i]/hi-1:0;
  slope200[i]=i>=60&&ma200[i-60]>0?ma200[i]/ma200[i-60]-1:0;ret60[i]=i>=60?c[i]/c[i-60]-1:0;ret252[i]=i>=252?c[i]/c[i-252]-1:0;}
 return {rsi,hist,pctB,band,ma50,ma200,atrPct,vol60,rangePos,dd252,slope200,ret60,ret252,scores,avg3:sma(c,756),avg5:sma(c,1260),avg10:sma(c,2520)};
}
type P={
 funding:'external'|'pool'; initFrac:number; monthly:number; lockMonths:number; contribMonths:number;
 highNeed:number; lowNeed:number; sellFrac:number; profit:number; discount:number;
 reinvestFrac:number; cooldown:number; reservePct:number;
 avgRef:'lock'|'cost'|'blend'; idleDeploy:'none'|'belowAvg'|'low'|'monthly';
 contribGate:number; // 0 always; else only buy if price < running avg*(1+gate)
 trendProtect:number; // 0 none; 1 halve sell in uptrend; 2 skip sell in uptrend
 rsiLow:number; rsiHigh:number; pctLow:number; pctHigh:number;
 sellScale:number; buySpacing:number;
 trendExit:number; // sell frac when close<MA200 falling (0 off)
 buyTrendGate:number; // 1 only buy/reinvest if close>MA200*0.9
 contribPause:number; // pause contribution if price < lockAvg*(1-x), 0 off
 profitTake:number; // sell sellFrac if close>ref*(1+x) regardless indicators, 0 off
 trailStop:number;
 sellGate:number; // -1 off; reinvest/buy only if price < lastSellPrice*(1-x)
 postContrib:number; // extra monthly contributions after unlock (months)
 scoreSell:number; // 1 scale sellFrac by highScore/4
 reserveDCA:number; // monthly deploy this frac of reserve when unlocked
 maxSellsYear:number; // cap sells per trailing 252 bars, 0 off
 rollingRef:number;
 coreFloor:number; targetUp:number; targetRange:number; targetDown:number; rebalanceBand:number;
 volCap:number; contribTrend:number; rangeBuy:number; rangeSellGate:number; rebuyBoost:number;
 sellExcessOnly:number; cashYield:number; oppRate:number; trendSellScale:number; cashCap:number; downSellScale:number; targetBuyFrac:number; severeDown:number; decayGuard:number; contribRetGate:number; initStageMonths:number; contribRangeMax:number; contribBelowAvg:number;
};

const PARAMS:P={"funding": "pool", "initFrac": 0.1, "monthly": 15000, "lockMonths": 36, "contribMonths": 36, "highNeed": 4, "lowNeed": 1, "sellFrac": 0.05, "profit": 0.4, "discount": 0.15, "reinvestFrac": 0.5, "cooldown": 0, "reservePct": 0.5, "avgRef": "blend", "idleDeploy": "belowAvg", "contribGate": 0.05, "trendProtect": 2, "rsiLow": 30, "rsiHigh": 75, "pctLow": 0.4, "pctHigh": 0.9, "sellScale": 1, "buySpacing": 0.08, "trendExit": 0, "buyTrendGate": 0, "contribPause": 0.3, "profitTake": 1.5, "trailStop": 0, "sellGate": 0.1, "postContrib": 12, "scoreSell": 1, "reserveDCA": 0, "maxSellsYear": 0, "rollingRef": 0, "coreFloor": 0, "targetUp": -1, "targetRange": 0.5, "targetDown": 0.2, "rebalanceBand": 0.09, "volCap": 0.3, "contribTrend": 0.05, "rangeBuy": 0.15, "rangeSellGate": 0, "rebuyBoost": 2, "sellExcessOnly": 0, "cashYield": 0, "oppRate": 0.03, "trendSellScale": 1, "cashCap": -1, "downSellScale": 2.5, "targetBuyFrac": 0.25, "severeDown": 0.5, "decayGuard": 0, "contribRetGate": 0, "initStageMonths": 0, "contribRangeMax": 0.4, "contribBelowAvg": 0.05};
export function runRollingBacktest(barsIn: RawKline[], fund = 1_000_000): RollingBacktestResult | null {
 const bars:Bar[] = barsIn.filter(b => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
 if (bars.length < 80) return null;
 const INIT = fund > 0 ? fund : 1_000_000;
 const p:P = { ...PARAMS, monthly: INIT * 0.015 };
 const ind = indicators(bars);
 const sc=ind.scores(p.rsiLow,p.rsiHigh,p.pctLow,p.pctHigh);
 let cash=INIT,shares=0,reserve=0,contribExternal=0,contribExternalFV=0,contribCount=0;const finalDate=new Date(bars[bars.length-1].date+'T00:00:00Z');
 let lockCost=0,lockShares=0,costBasis=0,lastTrade=-999,lastBuyPrice=0,reinvestBuys=0;
 let firstSell=false,pending:any=null,peak=0,lastSellPrice=0;const sellBars:number[]=[];
 const logs:RollingLog[]=[]; let peakEquity=INIT,maxDrawdown=0;
 // 少過1股嘅碎股交易照原邏輯執行；顯示上聚合入帳，令帳本總持股連貫到摘要，
 // 唔再出現尾段持股突然消失，亦唔會逐筆顯示0股。
 type DustLog=RollingLog&{firstDate:string;count:number;weightedPrice:number};
 let dustLog:DustLog|null=null;
 const flushDustLog=()=>{
   if(!dustLog)return;
   const {firstDate,count,weightedPrice,...log}=dustLog;
   logs.push({...log,price:log.shares>0?weightedPrice/log.shares:log.price,
     reasonLabel:`${firstDate}至${log.date}多次少過1股碎股${log.side==='SELL'?'沽出':'買入'}聚合入帳（共${count}次）`});
   dustLog=null;
 };
 const addLog=(signalDate:string,date:string,side:'BUY'|'SELL',actionLabel:string,qty:number,price:number,reasonLabel:string)=>{
   if(qty>=1){flushDustLog();logs.push({signalDate,date,side,actionLabel,shares:qty,price,reasonLabel,holdingAfter:shares});return;}
   if(qty<=0)return;
   if(dustLog&&dustLog.side!==side)flushDustLog();
   if(!dustLog)dustLog={signalDate,date,firstDate:date,side,
     actionLabel:side==='SELL'?'塵埃沽出（聚合）':'塵埃買入（聚合）',
     shares:0,price,reasonLabel:'',holdingAfter:shares,count:0,weightedPrice:0};
   dustLog.date=date;dustLog.shares+=qty;dustLog.weightedPrice+=qty*price;
   dustLog.holdingAfter=shares;dustLog.count++;
 };
 const lockEnd=new Date(bars[0].date+'T00:00:00Z');lockEnd.setUTCFullYear(lockEnd.getUTCFullYear()+p.lockMonths/12);
 const lockEndStr=lockEnd.toISOString().slice(0,10);
 const buy=(amt:number,price:number,fromReserve=false)=>{
   const avail=fromReserve?reserve:cash;const spend=Math.min(avail,amt);
   const qty=spend/(price*(1+FEE));if(qty<=0)return 0;
   const cost=qty*price*(1+FEE);
   if(fromReserve)reserve-=cost;else cash-=cost;
   costBasis=(costBasis*shares+qty*price)/(shares+qty);shares+=qty;lastBuyPrice=price;
   return qty;
 };
 if(p.initFrac>0&&p.initStageMonths===0){
   const qty=buy(INIT*p.initFrac,bars[0].o);
   lockCost+=qty*bars[0].o;lockShares+=qty;addLog(bars[0].date,bars[0].date,'BUY','起步買入',qty,bars[0].o,'滾動式起步買入');
 }
 let curMonth='';
 for(let i=0;i<bars.length;i++){const b=bars[i];if(p.cashYield>0){cash*=1+p.cashYield/252;reserve*=1+p.cashYield/252;}
  const month=b.date.slice(0,7);const isMonthStart=month!==curMonth;curMonth=month;
  const unlocked=b.date>=lockEndStr;
  if(isMonthStart&&contribCount<p.contribMonths+p.postContrib&&(b.date<lockEndStr||contribCount>=p.contribMonths)){
    let amt=p.monthly;
    if(p.contribGate>0&&lockShares>0&&b.o>(lockCost/lockShares)*(1+p.contribGate))amt=0;
    if(p.contribPause>0&&lockShares>0&&b.o<(lockCost/lockShares)*(1-p.contribPause))amt=0;
    if(p.contribTrend>0&&i>200&&bars[i-1].c<ind.ma200[i-1]*(1-p.contribTrend)&&ind.slope200[i-1]<0)amt=0;
    if(p.severeDown>0&&i>252&&(ind.dd252[i-1]<-p.severeDown||bars[i-1].c<ind.ma200[i-1]*(1-p.severeDown)))amt=0;
    if(p.decayGuard>0&&i>60&&ind.vol60[i-1]>p.decayGuard&&ind.ret60[i-1]<0)amt=0;
    if(p.contribRetGate>0&&i>252&&ind.ret252[i-1]<-p.contribRetGate)amt=0;
    if(p.contribRangeMax>=0&&i>252&&ind.rangePos[i-1]>p.contribRangeMax)amt=0;
    if(p.contribBelowAvg>0&&i>252&&bars[i-1].c>ind.avg5[i-1]*(1+p.contribBelowAvg))amt=0;
    if(p.initStageMonths>0&&contribCount<p.initStageMonths)amt+=INIT*p.initFrac/p.initStageMonths;
    if(amt>0){
      if(p.funding==='external'){contribExternal+=amt;const yrs=Math.max(0,(finalDate.getTime()-new Date(b.date+'T00:00:00Z').getTime())/(365.25*86400000));contribExternalFV+=amt*Math.pow(1+p.oppRate,yrs);cash+=amt;}
      const qty=buy(amt,b.o);
      if(qty>0){if(b.date<lockEndStr){lockCost+=qty*b.o;lockShares+=qty;}contribCount++;addLog(b.date,b.date,'BUY','月供買入',qty,b.o,'每月供款（池內）');}
    } else contribCount++;
  }
  if(pending){
    if(pending.type==='SELL'&&shares>0){
      let frac=pending.frac;const tot=cash+reserve+shares*b.o;
      if(p.coreFloor>0&&shares*b.o>0)frac=Math.min(frac,Math.max(0,(shares*b.o-p.coreFloor*tot)/(shares*b.o)));
      const qty=shares*frac;const proceeds=qty*b.o*(1-FEE);
      shares-=qty;lastTrade=i;firstSell=true;lastSellPrice=b.o;sellBars.push(i);
      reserve+=proceeds*p.reservePct;cash+=proceeds*(1-p.reservePct);
      if(shares<=1e-12){shares=0;costBasis=0;}
      // 碎股塵埃沽出照研究口徑執行，顯示上由addLog聚合入帳。
      if(qty>0)addLog(pending.signalDate??b.date,b.date,'SELL','分段沽出',qty,b.o,pending.reason??'分段沽出');
    }else if(pending.type==='REINVEST'&&reserve>0){
      {const qty=buy(reserve*pending.frac,b.o,true);if(qty>0){reinvestBuys++;lastTrade=i;addLog(pending.signalDate??b.date,b.date,'BUY','再投入買入',qty,b.o,pending.reason??'再投入買入');}}
    }else if(pending.type==='BUY'&&cash>0){
      {const qty=buy(Math.min(cash,pending.amt),b.o);if(qty>0){lastTrade=i;addLog(pending.signalDate??b.date,b.date,'BUY','低位買入',qty,b.o,pending.reason??'低位買入');}}
    }else if(pending.type==='BUYALL'){
      let amt=pending.amt;const q1=buy(Math.min(reserve,amt),b.o,true);amt-=q1*b.o*(1+FEE);
      const q2=amt>0?buy(Math.min(cash,amt),b.o):0;if(q1+q2>0){lastTrade=i;reinvestBuys++;addLog(pending.signalDate??b.date,b.date,'BUY','目標倉位買入',q1+q2,b.o,pending.reason??'目標倉位買入');}
    }
    pending=null;
  }
  const equityNow=cash+reserve+shares*b.c;if(equityNow>peakEquity)peakEquity=equityNow;if(peakEquity>0)maxDrawdown=Math.max(maxDrawdown,(peakEquity-equityNow)/peakEquity*100);
  if(!unlocked||i<60||i===bars.length-1)continue;
  const lockAvg=lockShares>0?lockCost/lockShares:0;if(lockAvg<=0)continue;
  let ref=p.avgRef==='lock'?lockAvg:p.avgRef==='cost'?(costBasis>0?costBasis:lockAvg):(lockAvg+(costBasis>0?costBasis:lockAvg))/2;
  if(p.rollingRef===3)ref=ind.avg3[i];else if(p.rollingRef===5)ref=ind.avg5[i];else if(p.rollingRef===10)ref=ind.avg10[i];
  const sellGateOk=p.sellGate<0||lastSellPrice===0||b.c<lastSellPrice*(1-p.sellGate);
  const sellCapOk=p.maxSellsYear===0||sellBars.filter(x=>x>i-252).length<p.maxSellsYear;
  const spacingOk=p.buySpacing===0||lastBuyPrice===0||b.c<lastBuyPrice*(1-p.buySpacing);
  const uptrend=b.c>ind.ma200[i]&&ind.ma200[i]>ind.ma200[Math.max(0,i-20)];
  if(b.c>peak)peak=b.c;
  const downtrend=b.c<ind.ma200[i]&&ind.ma200[i]<ind.ma200[Math.max(0,i-20)];
  const regime=uptrend?'up':downtrend?'down':'range';
  let target=regime==='up'?p.targetUp:regime==='down'?p.targetDown:p.targetRange;
  if(target>=0&&p.volCap>0)target*=Math.min(1,p.volCap/Math.max(.05,ind.vol60[i]));
  const equity=cash+reserve+shares*b.c,weight=equity>0?shares*b.c/equity:0;
  const buyBlocked=(p.severeDown>0&&(ind.dd252[i]<-p.severeDown||b.c<ind.ma200[i]*(1-p.severeDown)))||(p.decayGuard>0&&ind.vol60[i]>p.decayGuard&&ind.ret60[i]<0);
  if(sellCapOk&&i-lastTrade>=p.cooldown&&shares>0&&p.trailStop>0&&peak>lockAvg&&b.c<peak*(1-p.trailStop)){
    pending={type:'SELL',frac:1,signalDate:b.date,reason:'追蹤止蝕分段沽出'};peak=b.c;
  }else if(sellCapOk&&i-lastTrade>=p.cooldown&&shares>0&&p.trendExit>0&&downtrend&&b.c<lockAvg){
    pending={type:'SELL',frac:p.trendExit,signalDate:b.date,reason:'向下走勢分段沽出'};
  }else if(sellCapOk&&i-lastTrade>=p.cooldown&&shares>0&&p.profitTake>0&&b.c>ref*(1+p.profitTake)){
    pending={type:'SELL',frac:p.sellFrac,signalDate:b.date,reason:'升逾參考均價，分段沽出'};
  }else if(sellCapOk&&i-lastTrade>=p.cooldown&&shares>0&&sc.high[i]>=p.highNeed&&b.c>ref*(1+p.profit)&&b.c>lockAvg){
    if(!(p.trendProtect===2&&uptrend)&&!(p.rangeSellGate===1&&p.rangeBuy>=0&&ind.rangePos[i]<.65)){
      let frac=p.sellFrac;
      if(p.sellExcessOnly===1&&target>=0&&weight>0)frac=Math.min(frac,Math.max(0,(weight-target)/weight));
      if(p.sellScale===1)frac=Math.min(.6,p.sellFrac*(1+Math.max(0,b.c/ref-1)*2));
      if(p.scoreSell===1)frac*=sc.high[i]/4;
      if(p.trendProtect===1&&uptrend)frac/=2;if(uptrend)frac*=p.trendSellScale;if(downtrend)frac*=p.downSellScale;
      pending={type:'SELL',frac,signalDate:b.date,reason:'四指標高位合一，賣價高過平均成本'};
    }
  }else if(!buyBlocked&&p.cashCap>=0&&isMonthStart&&cash+reserve>100&&weight<1-p.cashCap&&!(downtrend&&b.c<ind.ma200[i]*.8)){
    pending={type:'BUYALL',amt:Math.min(cash+reserve,(1-p.cashCap-weight)*equity),signalDate:b.date,reason:'現金上限目標倉位買入'};
  }else if(!buyBlocked&&target>=0&&cash+reserve>100&&weight<target-p.rebalanceBand&&(isMonthStart||(p.rangeBuy>=0&&ind.rangePos[i]<=p.rangeBuy))&&sellGateOk){
    pending={type:'BUYALL',amt:Math.min(cash+reserve,(target-weight)*equity*p.rebuyBoost*p.targetBuyFrac),signalDate:b.date,reason:regime==='down'?'向下走勢目標倉位':'橫行走勢目標倉位'};
  }else if(!buyBlocked&&isMonthStart&&p.reserveDCA>0&&reserve>100&&sellGateOk){
    pending={type:'REINVEST',frac:p.reserveDCA,signalDate:b.date,reason:'沽出保留池分注再投入'};
  }else if(!buyBlocked&&i-lastTrade>=p.cooldown&&reserve>100&&sellGateOk&&b.c<ref*(1-p.discount)&&sc.low[i]>=p.lowNeed&&spacingOk&&(p.buyTrendGate===0||b.c>ind.ma200[i]*0.9)){
    pending={type:'REINVEST',frac:Math.min(1,p.reinvestFrac*p.rebuyBoost),signalDate:b.date,reason:'四指標低位，沽出錢再投入'};
  }else if(!buyBlocked&&i-lastTrade>=p.cooldown&&cash>100&&sellGateOk&&spacingOk&&(p.buyTrendGate===0||b.c>ind.ma200[i]*0.9)&&(
      (firstSell&&b.c<ref&&sc.low[i]>=p.lowNeed)||
      (p.idleDeploy==='belowAvg'&&b.c<ref*(1-p.discount))||
      (p.idleDeploy==='low'&&sc.low[i]>=p.lowNeed&&b.c<ref)||
      (p.idleDeploy==='monthly'&&isMonthStart))){
    const eq=cash+reserve+shares*b.c;
    pending={type:'BUY',amt:Math.min(cash,eq*.35*p.rebuyBoost),signalDate:b.date,reason:'低過參考均價分注買入'};
  }
 }
 flushDustLog();
 const holdingValue=shares*bars[bars.length-1].c;
 const finalFund=cash+reserve+holdingValue;
 const buyCount=logs.filter(log=>log.side==='BUY').length;
 const sellCount=logs.filter(log=>log.side==='SELL').length;
 return {stats:{totalReturn:(finalFund/INIT-1)*100,finalFund,maxDrawdown,tradeCount:logs.length,buyCount,sellCount,holdingShares:shares,holdingValue,cash,reserve,tradingDays:bars.length,startDate:bars[0].date,endDate:bars[bars.length-1].date},logs};
}
