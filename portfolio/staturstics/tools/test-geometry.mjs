import assert from 'node:assert/strict';
import {
  makeTriPrism, shapeGeometry, solidAngleFractions, buildXml, summarize, binomialFit,
  DEFAULT_PARAMS, EQUILATERAL_HEIGHT, BINOMIAL_ORDER, BINOMIAL_TARGET
} from '../sim-core.js';

const near = (a,b,tol=1e-10) => assert.ok(Math.abs(a-b) <= tol, `${a} != ${b}`);
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const faces=[[0,1,2],[3,4,5],[0,1,4,3],[1,2,5,4],[2,0,3,5]];
for (const aspect of [.25,.872,2.5]) {
 for (const height of [.2,.4,EQUILATERAL_HEIGHT,1.5]) {
  const g=makeTriPrism(aspect,.016,height);
  assert.equal(g.verts.length,6); assert.equal(g.normals.length,5);
  for(let i=0;i<3;i++) near(g.verts.reduce((s,v)=>s+v[i],0),0);
  near(Math.max(...g.verts.map(v=>v[0]))-Math.min(...g.verts.map(v=>v[0])),aspect*.016);
  near(Math.max(...g.verts.map(v=>v[2]))-Math.min(...g.verts.map(v=>v[2])),height*.016);
  for(let i=0;i<5;i++){
    const n=g.normals[i], ds=g.verts.map(v=>dot(v,n)), top=Math.max(...ds);
    near(Math.hypot(...n),1);
    for(const j of faces[i]) near(ds[j],top);
    assert.ok(top>0);
  }
  const p=solidAngleFractions(g.verts,g.normals);
  near(p.reduce((s,x)=>s+x,0),1);
  near(p[0],p[1]); near(p[2],p[4]);
  assert.ok(p.every(x=>x>0&&x<1));
 }
}
assert.deepEqual(makeTriPrism(.624,.016),makeTriPrism(.624,.016,EQUILATERAL_HEIGHT));
assert.deepEqual(shapeGeometry(.624,DEFAULT_PARAMS),makeTriPrism(.624,.016));
const params={...DEFAULT_PARAMS,height_ratio:0.40021343534780873};
const start=shapeGeometry(0.8715590017616288,params);
BINOMIAL_ORDER.forEach((face,i)=>near(solidAngleFractions(start.verts,start.normals)[face],BINOMIAL_TARGET[i]));
assert.notEqual(buildXml(.872,1,params),buildXml(.872,1,DEFAULT_PARAMS));
const counts=[100,100,400,600,400];
const row=summarize(.872,counts,1600,0,0,params);
near(binomialFit(row).loss,0); near(binomialFit(row).p,1);
near(row.chi2_p_slopes,1,2e-7);
assert.ok(binomialFit(summarize(.872,[320,320,320,320,320],1600,0,0,params)).loss>0);
console.log('Geometry, face mapping, solid-angle symmetry, analytic starting point and target metric passed.');
