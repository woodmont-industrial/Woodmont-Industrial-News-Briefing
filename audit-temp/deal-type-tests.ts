import {applyTransactionFilter,isRoutableRegionalDeal,isNearTitleDuplicate} from './src/server/newsletter-filters.js';
import {meetsDealThreshold} from './src/shared/deal-threshold.js';
import {crossDayRepeatConfirmed,dealEventFromTitleKey,dealEventsSameDeal,extractCrossDayDedupSignatures,confirmedSignature,entityKeysSameDeal,extractEntityDealKey,counterpartyKeysSameDeal,extractCounterpartyDealKey} from './src/shared/url-utils.js';
import {normalizeTitleKey} from './src/server/newsletter-filters.js';
const log=console.log;console.log=()=>{};
const mk=(title:string,description='')=>({id:title,title,description,content_text:description,category:'transactions',link:'https://re-nj.com/x',url:'https://re-nj.com/x',_woodmontApprove:true,_woodmontConfidence:95,_woodmontReason:'ok',_woodmontClassifier:'groq',date_published:'2026-12-28T12:00:00Z',tags:['NJ']}) as any;
const T:[string,string,string,string][]=[
['undisclosed price, size given','Acme Realty buys 120,000 sq. ft. Edison, New Jersey warehouse','Terms were undisclosed.','IN'],
['undisclosed price, no size','Acme Realty buys Edison, New Jersey warehouse for undisclosed sum','','relevant ok'],
['sale-leaseback','Acme sells 140,000 sq. ft. Edison, New Jersey warehouse in $22 million sale-leaseback','','IN'],
['sale-leaseback, no figures','Acme completes sale-leaseback of Edison, New Jersey warehouse','','relevant ok'],
['financing amount only','Acme lands $45 million loan for 30,000 sq. ft. Edison, New Jersey warehouse','','not a sale'],
['small sale, big loan in body','Acme buys Edison, New Jersey warehouse for $4 million','The buyer obtained a $15 million credit facility for its portfolio.','OUT'],
['building size, not lease size','Tenant leases 12,000 sq. ft. at Edison, New Jersey warehouse','The space is within a 600,000-square-foot industrial building.','OUT'],
['building size FIRST then lease','Tenant signs lease at 600,000-square-foot Edison, New Jersey warehouse, taking 12,000 sq. ft.','','OUT'],
['small size first, large second','Two leases: 9,000 sq. ft. and 210,000 sq. ft. signed at Edison, New Jersey warehouse','','IN'],
['portfolio, small first building','Acme buys three-building Edison, New Jersey industrial portfolio: 40,000 sq. ft., 90,000 sq. ft. and 110,000 sq. ft.','','IN'],
['portfolio, no figures','Acme buys five-building industrial portfolio in Edison, New Jersey','','relevant ok'],
['price in billions','Acme buys Edison, New Jersey industrial portfolio for $1.2 billion','','IN'],
['price $1.2B','Acme buys Edison, New Jersey industrial portfolio for $1.2B','','IN'],
['hyphenated price','Acme pays $68.5-million for Edison, New Jersey warehouse','','IN'],
['small first price','Acme buys Edison, New Jersey warehouse for $52 million, up from $8 million in 2015','','IN'],
['old price first','Edison, New Jersey warehouse bought for $8 million in 2015 sells for $52 million','','IN'],
['size in words','Acme buys one million-square-foot Edison, New Jersey warehouse','','IN'],
['MSF','Acme buys 1.6 MSF Edison, New Jersey warehouse','','IN'],
['square metres','Acme buys 20,000-square-metre Edison, New Jersey warehouse','','note'],
['company takeover naming a plant','Acme acquires widget maker for $100 million, including Edison, New Jersey warehouse','','not a sale'],
['construction','Acme breaks ground on 300,000 sq. ft. Edison, New Jersey warehouse','','not a sale'],
['truncated headline','Acme buys 120,000 sq. ft. warehouse in Edi…','','note'],
];
log('TYPE | expected | Transactions | Relevant route | sizeSF | $M');
for(const [n,t,d,e] of T){const a=mk(t,d);const h=meetsDealThreshold(t+' '+d);let r='err';try{r=String(isRoutableRegionalDeal(mk(t,d)))}catch(x){r='err'};log([n,e,applyTransactionFilter([a]).length?'IN':'out',r,h.sizeSF,h.priceMillion].join(' | '))}
const P:[string,string,string,boolean][]=[
['same broker, 2 towns','JLL arranges sale of 120,000 sq. ft. Edison, New Jersey warehouse','JLL arranges sale of 122,000 sq. ft. Cranbury, New Jersey warehouse',false],
['same broker+town, diff size','JLL arranges sale of 120,000 sq. ft. Edison, New Jersey warehouse','JLL arranges sale of 310,000 sq. ft. Edison, New Jersey warehouse',false],
['same broker+town, no figures','JLL arranges sale of Edison, New Jersey warehouse','JLL arranges sale of second Edison, New Jersey warehouse',false],
['same developer, 2 leases one park','[firm 1] signs 100,000 sq. ft. lease at Edison, New Jersey industrial park with food distributor','[firm 1] signs 101,000 sq. ft. lease at Edison, New Jersey industrial park with furniture importer',false],
['same town+size, diff parties','Acme buys 100,000 sq. ft. Edison, New Jersey warehouse','Zenith buys 100,500 sq. ft. Edison, New Jersey warehouse',false],
['same buyer, lease vs sale','Acme buys 100,000 sq. ft. Edison, New Jersey warehouse','Acme leases 100,000 sq. ft. Edison, New Jersey warehouse',false],
['CoStar prefix, different deals','News | Central Florida investor acquires warehouse in Lakeland','News | Wholesale tire distributor acquires Orlando-area warehouse for expansion',false],
['TRUE repeat, reworded with size','Acme buys 100,000 sq. ft. Edison, New Jersey warehouse','Acme Realty acquires 100K SF industrial building in Edison, New Jersey',true],
['TRUE repeat, no figures (Hillwood)','Hillwood sells Cecil Commerce Center warehouse for $71M','Hillwood Spins Off 615K-SF Jax Warehouse',true],
['TRUE repeat (Kraken)','Kraken opens first US manufacturing facility in Florida for K3 Scout USVs','Maritime defense firm Kraken opens first U.S. manufacturing facility in Flagler Beach, bringing 200-plus jobs',true],
['TRUE repeat (CoreWeave)','CoreWeave Joins 193 MW Florida Data Center Project','CoreWeave proposes a 192.5 MW Florida data center',true],
['TRUE repeat (Vineland)','Vantage Commercial facilitates sale of former industrial manufacturing facility in Vineland','Investor buys 8,000 sq. ft. ex-manufacturing property in Vineland, Vantage Commercial says',true],
];
log('\nPAIR | should match | next-day block | same-day title dup | via');
for(const [n,x,y,w] of P){const k=normalizeTitleKey(x);const via:string[]=[];const sx=extractCrossDayDedupSignatures(x),sy=extractCrossDayDedupSignatures(y);const sh=sy.filter(s=>sx.includes(s));for(const s of sh)if(confirmedSignature(s,y,[k]))via.push('sig:'+s);
const ea=dealEventFromTitleKey(k),eb=dealEventFromTitleKey(normalizeTitleKey(y));if(ea&&eb&&dealEventsSameDeal(ea,eb))via.push('event');const b=via.length>0;const nd=isNearTitleDuplicate(mk(x),mk(y));
log([(b===w?'ok  ':'BAD ')+n,w,b,nd,via.join(',')||('shared-unconfirmed:'+sh.join(','))].join(' | '))}
