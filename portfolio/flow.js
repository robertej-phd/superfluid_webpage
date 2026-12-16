// Deterministic plots. Render once per size or figure change, never on a timer.
function plot(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const scale = Math.min(devicePixelRatio, 2);
  canvas.width = w * scale;
  canvas.height = h * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.globalCompositeOperation = 'lighter';
  const mode = canvas.dataset.plot;
  const sin = Math.sin, cos = Math.cos;
  let seed = 71;
  const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  function line(points, color, width = 0.8) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (const [x,y] of points) ctx.lineTo(x,y);
    ctx.stroke();
  }

  if (mode === 'layers') {
    const r = Math.min(w * .36, h * .39);
    const project = (x,y,z) => [w*.51+r*(x-y)*.77, h*.5+r*((x+y-1)*.39+z)];
    for(let layer=0; layer<4; layer++) {
      const z = layer*.46-.75;
      for (let i=0; i<=14; i++) {
        const t = i/14;
        const color = i%14 ? '#1988bc65' : '#57e4ff';
        line([project(t,0,z),project(t,1,z),project(t,1,z+.13)],color);
        line([project(0,t,z),project(1,t,z),project(1,t,z+.13)],color);
      }
      line([project(0,1,z+.13),project(1,1,z+.13),project(1,0,z+.13)],'#298bff');
    }
    return;
  }
  if (mode === 'terrain') {
    function point(x,y) {
      const height = .54*Math.exp(-8*(x*x+y*y)) + .25*Math.exp(-11*((x-.55)**2+(y+.35)**2));
      return [w*(.5+.29*x-.21*y),h*(.64+.13*x+.17*y-height+.05*sin(5*x+4*y))];
    }
    for(let i=-18; i<=18; i++) {
      const a=[], b=[];
      for(let j=-36;j<=36;j++) {
        a.push(point(i/18,j/36));
        b.push(point(j/36,i/18));
      }
      line(a,'#228ee59c');
      line(b,'#44edffaf');
    }
    return;
  }
  // A folded sheet parameterized by distance along the flow and strand depth.
  function wave(x,t) {
    if(mode==='interference') return .48+.21*sin(8*x+t*4)+.1*cos(14*x-t*2)+.14*t;
    if(mode==='pulse') return .5+.27*sin(18*x+2*t)*Math.exp(-9*(x-.6)**2)+.21*t;
    return .51 + .19*sin(7*x-1.9+t*1.5) + .13*sin(10*x-1.35-t*1.7)
      + .18*t + .055*cos(15*x+4*t);
  }
  for(let i=0;i<230;i++) {
    const t=(i/229)*2-1;
    const points=[];
    for(let j=0;j<=320;j++) {
      const x=j/320;
      points.push([x*w,wave(x,t)*h]);
    }
    const shade = t<-.32 ? '23,80,240' : t<.3 ? '0,150,255' : '15,220,235';
    const opacity = (.09+.26*rand())*(1-.8*Math.abs(t)**4);
    line(points,'rgba('+shade+','+opacity+')',.78);
    if(i%6===0) line(points,'rgba('+shade+',.025)',9);
    for(let k=0;k<120;k++) {
      const x=rand(), spread=rand()**6;
      const y=wave(x,t)+(rand()-.5)*(.015+spread*.42);
      ctx.fillStyle='rgba('+shade+','+(.12+rand()*.62)+')';
      const size=.35+rand()**4*1.3;
      ctx.fillRect(x*w,y*h,size,size);
    }
  }
}

const plots = document.querySelectorAll('canvas[data-plot]');
const observer = new ResizeObserver(entries => entries.forEach(entry => plot(entry.target)));
plots.forEach(canvas => observer.observe(canvas));
const figure = document.querySelector('.figure');
if (figure) {
  const names = ['Flow field','Interference','Pulse'];
  let index = 0;
  figure.querySelectorAll('button').forEach(button => {
    button.onclick = () => {
      index = (index + Number(button.value) + names.length) % names.length;
      figure.querySelector('output').textContent = 'Fig. 0' + (index+1) + ' / ' + names[index];
      const canvas = figure.querySelector('canvas');
      canvas.dataset.plot = names[index].toLowerCase();
      plot(canvas);
    };
  });
}

document.addEventListener('click', event => {
  document.querySelectorAll('details[open]').forEach(menu => {
    if (!menu.contains(event.target) || event.target.closest('a')) menu.open = false;
  });
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') document.querySelectorAll('details[open]').forEach(menu => {
    menu.open = false;
    menu.querySelector('summary').focus();
  });
});

const file = document.querySelector('input[type=file]');
if (file) file.onchange = () => {
  const model = file.files[0];
  document.querySelector('.filename').textContent = model ? model.name : 'Choose an STL file';
};
const description = document.querySelector('textarea');
if (description) {
  description.oninput = () => {
    document.querySelector('.count').textContent = description.value.length + ' / 5000';
  };
  description.oninput();
}
