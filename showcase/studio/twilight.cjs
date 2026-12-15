// Render an original panoramic landscape offline. No canvas or asset requests at runtime.
const { chromium } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");

function landscape() {
  const W = 1680, H = 900, S = 1.6, tau = Math.PI * 2;
  const canvas = document.createElement("canvas");
  canvas.width = W * S;
  canvas.height = H * S;
  const c = canvas.getContext("2d");
  c.scale(S, S);
  let state = 2107;
  const random = () => (state = state * 16807 % 2147483647) / 2147483647;
  const between = (a,b) => a + random() * (b-a);
  const stops = (g, colors) => {
    colors.forEach((color,i) => g.addColorStop(i/(colors.length-1),color));
    return g;
  };
  const yGrad = (y,h,...colors) => stops(c.createLinearGradient(0,y,0,y+h),colors);
  function box(x,y,w,h,color) {
    c.fillStyle = color;
    c.fillRect(x,y,w,h);
  }
  function dot(x,y,r,color) {
    c.fillStyle = color;
    c.beginPath();
    c.arc(x,y,r,0,tau);
    c.fill();
  }
  function glow(x,y,w,h,...colors) {
    c.save();
    c.translate(x,y);
    c.scale(w,h);
    dot(0,0,1,stops(c.createRadialGradient(0,0,0,0,0,1),colors));
    c.restore();
  }
  function poly(color,...xy) {
    c.fillStyle=color;
    c.beginPath();
    for(let i=0;i<xy.length;i+=2) c.lineTo(xy[i],xy[i+1]);
    c.closePath();
    c.fill();
  }
  const moon = 1175, cy = 380;
  box(0,0,W,H,yGrad(0,650,"#101a39","#283769","#565a99","#ac83ab","#ffc89c"));
  glow(moon,610,790,530,"#ffd58f","#ff998779","#9c79cd00");
  glow(1540,140,600,370,"#546cc338","#7262c000");
  for(let i=0;i<1460;i++){
    const x=between(0,W),y=between(0,515);
    c.globalAlpha=between(.2,1)*(1-y/550);
    dot(x,y,.22+random()**4*1.15,random()>.4?"#fff6dc":"#b0d9ff");
  }
  c.globalAlpha=1;
  function gleam(x,y,r){
    glow(x,y,4*r,4*r,"#ffc87980","#ffdd9300");
    poly("#fff4cd",x-r,y,x-1,y-1,x,y-r*1.4,x+1,y-1,x+r,y,x+1,y+1,x,y+r*1.4,x-1,y+1);
  }
  for(const p of [[816,251,5],[1020,110,3],[1452,325,4],[344,126,3],[1327,163,5],[1564,195,3],[662,412,3]]) gleam(...p);
  // Thin cirrus tapering into the last light.
  for(let i=0;i<42;i++){
    const x=between(450,1780),y=between(315,600);
    if(Math.abs(x-moon)<160) continue;
    const d=between(40,270);
    for(let k=0;k<50;k++){
      const t=random(), w=d*(1-t)*between(.15,.85);
      c.globalAlpha=between(.012,.052);
      box(x+t*d,y+Math.sin(4*t)*6+between(-5,6),w,between(.8,3),"#ffdfb7");
    }
  }
  c.globalAlpha=1;
  glow(moon,cy,275,275,"#fff8be","#ffc47663","#ffad5f00");
  glow(moon,cy,141,141,"#fff4ca","#ffe491bd","#ffd68900");
  dot(moon,cy,96,yGrad(cy-96,192,"#fffce2","#fff2c8","#ffca89"));
  c.save();
  c.translate(moon,cy);
  for(const r of [152,210]){
    c.strokeStyle="#ffe6c251";
    c.lineWidth=.9;
    c.beginPath(); c.arc(0,0,r,0,tau); c.stroke();
  }
  for(let i=0;i<60;i++){
    c.rotate(tau/60);
    const major=i%5===4;
    box(-.7,-151,major?1.7:1.15,major?12:5,major?"#fff1ce":"#fff5db88");
  }
  c.strokeStyle="#fff0b5"; c.lineWidth=2;
  c.beginPath(); c.arc(0,0,210,-tau*.25,-tau/12); c.stroke();
  gleam(210*Math.cos(tau/12),-105,9);
  c.restore();
  // Distant ridges from recursively displaced contours.
  function ridge(points, roughness, color, base=H){
    const path=[];
    function split(x,y,u,v,a){
      if(u-x<1.6){path.push(x,y); return;}
      const mid=(x+u)/2, val=(y+v)/2+between(-a,a);
      split(x,y,mid,val,a*.57); split(mid,val,u,v,a*.57);
    }
    for(let i=2;i<points.length;i+=2) split(...points.slice(i-2,i+2),roughness);
    poly(color,...path,...points.slice(-2),points.at(-2),base,points[0],base);
    return path;
  }
  ridge([0,455,445,488,635,432,822,499,953,464,1039,513,1160,544,1231,524,1360,481,1500,518,W,430],20,"#a17b99");
  ridge([0,512,450,405,650,518,775,489,901,540,1000,520,1115,570,1280,530,1455,452,1521,483,W,404],16,yGrad(445,160,"#645f96","#cc8290"));
  ridge([0,537,442,510,605,492,890,570,1030,561,1160,595,1290,570,1480,511,W,491],9,yGrad(460,150,"#3f4777","#8d6a91"));
  glow(1175,573,480,120,"#ffb88572","#ffbc8200");
  box(0,600,W,300,yGrad(600,200,"#c692a3","#646499","#344374","#1b294c"));
  glow(1175,605,228,175,"#fff1b4","#ffb18988","#ffb78600");
  for(let i=0;i<4000;i++){
    const y=between(600,813), x=between(520,W);
    box(x,y,between(1,34),between(.35,1.6),random()>.5?"#30336229":"#fff1d222");
    if(i%7===0){
      const d=between(0,1);
      box(moon+between(-1,1)*(24+100*d)*random()**1.4,601+d*181,between(1,28),between(.5,2.2),"#ffe2a6ad");
    }
  }
  function pine(x,y,h,col) {
    const r=h*.17;
    box(x-r*.07,y-h,r*.14,h,col);
    for(let i=0;i<20;i++){
      const t=i/22, w=r*(.08+t)*between(.55,1.2), yy=y-h+h*t;
      poly(col,x,yy-h*.13,x-w,yy+h*.06,x-w*.4,yy+h*.03,x,yy+h*.09,x+w*between(.7,1.3),yy+h*.06);
    }
  }
  function forest(points,noise,col,h,base,skip=()=>false){
    // A rippled waterline breaks the hard edge of the tree line.
    if(base<H){
      for(let i=0;i<200;i++){
        const x=between(points[0],points.at(-2));
        const length=between(2,53);
        const depth=between(1,14);
        c.globalAlpha=between(.08,.55)*(1-depth/16);
        box(x,base+depth-2,length,between(.45,2),col);
      }
      c.globalAlpha=1;
    }
    const line=ridge(points,noise,col,base);
    for(let i=0; i<line.length; i+=2){
      const x=line[i],y=line[i+1];
      if(random()>.27||skip(x)) continue;
      pine(x,y+3,h*between(.22,1),col);
    }
  }
  forest([0,416,330,433,697,553,801,563,947,592,1133,603],6,"#4e507d",14,605);
  forest([1253,603,1336,583,1540,501,W,532],7,"#51517d",15,608);
  for(let i=0;i<72;i++){
    const x=between(830,1510);
    if(x>1090&&x<1320) continue;
    const y=between(594,603);
    dot(x,y,between(.48,1.4),"#ffca8c");
    glow(x,y,7,6,"#ffc05982","#ffc07300");
    box(x,610,1,between(3,14),"#ffc9786e");
  }
  forest([0,508,610,559,726,584,842,581,944,630,1020,640],6,"#333863",23,641);
  forest([1275,648,1410,601,1510,596,W,497],8,"#282f56",29,650);
  forest([0,445,392,551,551,562,721,620,836,637,909,676,1004,690],6,"#232b51",45,693);
  forest([1076,786,1200,711,1315,675,1440,650,1500,635,W,524],6,"#171f41",62,H,x=>x<1180);
  // A small lit cabin on the ridge.
  const roof="#131936";
  box(1383,524,13,36,roof);
  box(1380,521,19,6,roof);
  poly("#442e42",1320,602,1360,554,1400,602,1400,675,1320,675);
  box(1392,600,61,73,roof);
  poly("#282441",1358,555,1426,555,1466,607,1393,607);
  poly(roof,1304,608,1357,546,1432,546,1471,604,1460,604,1423,558,1357,558,1317,608);
  poly("#251b37",1357,548,1406,606,1393,606,1357,562);
  for(const [x,y,w,h] of [[1348,578,15,16],[1331,614,21,24],[1362,615,19,31],[1411,616,13,17],[1434,616,12,17]]){
    glow(x+w/2,y+h/2,w*2.5,h*2.1,"#ff9b37bc","#ff943000");
    box(x,y,w,h,"#ffb04f"); box(x+2,y+1,w-4,h-5,"#ffdf85");
    box(x+w/2-1,y,2,h,"#7e3e34"); box(x,y+h*.4,w,2,"#7e3e34");
  }
  forest([890,847,1066,778,1178,721,1275,659,1413,648,1493,610,1680,520],5,"#111932",55,H,x=>x<1220||x>1295&&x<1460);
  for(const [x,y,h] of [[1287,667,101],[1306,666,71],[1486,645,155],[1516,636,120],[1540,621,202],[1580,622,176],[1620,618,251],[1648,627,194],[1670,609,295]]) pine(x,y,h,"#111932");
  forest([0,555,330,608,614,670,793,738,1046,838,1217,791,1486,716,W,640],9,"#0d152b",88,H,x=>x>759&&x<1245);
  for(let i=0;i<100;i++){
    const x=between(1170,W), y=between(676,855);
    if(y<835-(x-1170)*.4) continue;
    dot(x,y,between(.5,1.9),"#f6af5db8"); glow(x,y,7,7,"#ffaf3b52","#ffac4500");
  }
  box(0,0,W,H,stops(c.createLinearGradient(0,0,1040,0),["#10172eea","#111932cc","#151b38b9","#151d3e75","#10193500"]));
  box(0,700,W,200,yGrad(700,200,"#0e162900","#101727"));
  const pixels=c.getImageData(0,0,canvas.width,canvas.height);
  for(let i=0;i<pixels.data.length;i+=4){
    const noise=(random()+random()-1)*9;
    for(let k=0;k<3;k++) pixels.data[i+k]+=noise;
  }
  c.putImageData(pixels,0,0);
  return canvas.toDataURL("image/webp",.94).split(",")[1];
}

(async()=>{
  const browser=await chromium.launch({channel:"chrome"});
  try{
    const data=await (await browser.newPage()).evaluate(landscape);
    fs.writeFileSync(path.join(__dirname, "../site/twilight.webp"),Buffer.from(data,"base64"));
  }finally{await browser.close();}
})();
