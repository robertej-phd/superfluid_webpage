import assert from 'node:assert/strict';
import { exportPrismSTL, prismSTLFilename, DEFAULT_PARAMS, EQUILATERAL_HEIGHT, GEOMETRIC_SOLUTION, shapeGeometry } from '../sim-core.js';

const near=(a,b,tol=1e-5)=>assert.ok(Math.abs(a-b)<=tol,`${a} != ${b}`);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
function inspect(aspect, params) {
  const bytes=exportPrismSTL(aspect,params);
  const d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const count=d.getUint32(80,true);
  assert.equal(count,8);
  assert.equal(bytes.length,84+50*count);
  const points=[],edges=new Map();
  let volume=0;
  for(let i=0;i<count;i++){
    const pos=84+50*i;
    const vector=(k)=>[0,1,2].map(j=>d.getFloat32(pos+4*(k+j),true));
    const n=vector(0),a=vector(3),b=vector(6),c=vector(9);
    assert.ok([n,a,b,c].flat().every(Number.isFinite));
    const normal=cross(sub(b,a),sub(c,a)),m=Math.hypot(...normal);
    assert.ok(m>0,'nondegenerate triangle');
    near(Math.hypot(...n),1);
    near(dot(n,normal)/m,1);
    for(const [u,v] of [[a,b],[b,c],[c,a]]){
      const x=u.join(','),y=v.join(','),key=[x,y].sort().join('|');
      const e=edges.get(key)??{count:0,direction:0};
      e.count++; e.direction+=x<y?1:-1; edges.set(key,e);
    }
    points.push(a,b,c);
    volume+=dot(a,cross(b,c))/6;
    assert.equal(d.getUint16(pos+48,true),0);
  }
  assert.equal(new Set(points.map(p=>p.join(','))).size,6);
  assert.equal(edges.size,12);
  for(const e of edges.values()){assert.equal(e.count,2);assert.equal(e.direction,0);}
  const g=shapeGeometry(aspect,params),h=params.height_ratio??EQUILATERAL_HEIGHT,w=params.side_mm;
  const zmin=Math.min(...g.verts.map(p=>p[2]));
  const uniq=[...new Map(points.map(p=>[p.join(','),p])).values()];
  for(const v of g.verts){
    const expected=[v[0]*1000,v[1]*1000,(v[2]-zmin)*1000];
    assert.ok(uniq.some(u=>u.every((x,i)=>Math.abs(x-expected[i])<1e-5)));
  }
  const span=i=>Math.max(...points.map(p=>p[i]))-Math.min(...points.map(p=>p[i]));
  near(span(0),aspect*w); near(span(1),w); near(span(2),h*w);
  near(Math.min(...points.map(p=>p[2])),0);
  near(volume,0.5*w*w*h*(aspect*w),Math.max(1e-4,volume*1e-6));
}
for(const a of [.25,.730,2.5]){
  for(const w of [4,16,60]){
    inspect(a,{...DEFAULT_PARAMS,side_mm:w});
    for(const h of [.2,.460,1.5]) inspect(a,{...DEFAULT_PARAMS,side_mm:w,height_ratio:h});
  }
}
assert.throws(()=>exportPrismSTL(0,DEFAULT_PARAMS));
const {aspect,height}=GEOMETRIC_SOLUTION;
const solutionParams={...DEFAULT_PARAMS,height_ratio:height};
inspect(aspect,solutionParams);
assert.equal(prismSTLFilename(aspect,solutionParams),'Staturstics-w16mm-Lw0.871559-hw0.400213.stl');
assert.equal(prismSTLFilename(.624,DEFAULT_PARAMS),'Staturstics-w16mm-Lw0.624-hw0.866.stl');
assert.equal(prismSTLFilename(.8123,{...DEFAULT_PARAMS,height_ratio:.55555}),'Staturstics-w16mm-Lw0.8123-hw0.55555.stl');
assert.equal(prismSTLFilename(.730,{...DEFAULT_PARAMS,height_ratio:.46}),'Staturstics-w16mm-Lw0.730-hw0.460.stl');
console.log('37 STL geometries passed: 8 facets, closed oriented edges, exact mm dimensions, flat base, positive expected solid volume.');
