import assert from "node:assert/strict";
import { geTax, isTaxExempt, rankMarket } from "./ranking.mjs";
import registry from "./ge-tax.json" with { type: "json" };
import { readFileSync } from "node:fs";
const mapping = JSON.parse(readFileSync(new URL("../data/mapping.json",import.meta.url)));
assert.equal(Object.keys(registry.items).length,48);
for(const [id,name] of Object.entries(registry.items)){
  assert.equal(mapping.find(x=>x.id===Number(id))?.name,name);
  assert.equal(geTax(Number(id),1000),0);
}
for(const [id,price,expected] of [[8013,500,0],[12934,140,2],[558,100,0],[554,49,0],[1436,49,0],[7936,50,1],[4151,2000000,40000],[20997,249999999,4999999],[20997,250000000,5000000],[20997,1000000000,5000000]]) assert.equal(geTax(id,price),expected);
assert.equal(isTaxExempt(7936),false);
const now=1800000000;
const id=8013;
const latest={data:{[id]:{high:500,low:495,highTime:now-10,lowTime:now-20}}};
const row={avgHighPrice:500,avgLowPrice:495,highPriceVolume:1000,lowPriceVolume:1000};
const five={timestamp:now-300,data:{[id]:row}};
const official={timestamp:now-3600,data:{[id]:row}};
const args={latest,five,official,mapping:[{id,name:"Teleport to house (tablet)",limit:10000}],fetchedAt:new Date(now*1000).toISOString()};
const result=rankMarket(args,now).rankings.bulk_consumables[0];
assert.equal(result.net_per_item,5);
assert.equal(result.tax_exempt,true);
assert.equal(result.tax_per_item,0);
assert.ok(result.modeled_gp_per_hour>0);
assert.ok(result.capital_efficiency_per_hour_percent>0);
assert.equal(rankMarket({...args,latest:{data:{[id]:{...latest.data[id],lowTime:now-500}}}},now).total_candidates,0);
assert.equal(rankMarket({...args,five:{...five,data:{[id]:{...row,lowPriceVolume:0}}}},now).total_candidates,0);
console.log("GE tax and ranking tests passed");
