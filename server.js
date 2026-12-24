// Wreck Yard game server. Runs the game's own engine; clients only send steering and perk presses.
// Needs Node 18+, no packages. Keep wreck-yard.html in the same folder. Start: node server.js
'use strict';
const http=require('http'),fs=require('fs'),vm=require('vm'),crypto=require('crypto'),path=require('path');
const PORT=process.env.PORT||8080;
const SB=(process.env.SUPABASE_URL||'').replace(/\/$/,''),ANON=process.env.SUPABASE_ANON_KEY||'',SERVICE=process.env.SUPABASE_SERVICE_KEY||'';
const HTML=fs.readFileSync(path.join(__dirname,'wreck-yard.html'),'utf8');
const SCRIPTS=[...HTML.replace(/<!--[\s\S]*?-->/,'').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>new vm.Script(m[1]));
const MAX_ROOMS=+process.env.MAX_ROOMS||50,MAX_PER_IP=12,IDLE_MS=5*60e3,GRACE_MS=20e3,MATCH_MAX_MS=60*60e3;
const rooms=new Map(),perIp=new Map();

// public settings only; the service key never leaves this process
const config=JSON.stringify({server:'self',url:SB,key:ANON}).replace(/</g,'\\u003c');
const PAGE=HTML.replace('<script>',()=>`<script>window.WY_CFG=${config};window.WY_CFG.server=location.origin</script>\n<script>`);

/* ---- one isolated copy of the game per room, with the browser stubbed out ---- */
function engine(){
  const any=()=>{const t=function(){};const p=new Proxy(t,{get:(o,k)=>k===Symbol.toPrimitive?()=>0:k in o&&k!=='length'&&k!=='name'?o[k]:(o[k]=any()),set:(o,k,v)=>(o[k]=v,true),apply:()=>any(),construct:()=>any()});return p};
  const els=new Map(),noop=()=>0;
  const ctx={console,crypto:crypto.webcrypto,performance,AbortSignal,devicePixelRatio:1,
    document:{getElementById:id=>els.get(id)||els.set(id,any()).get(id),createElement:any},
    addEventListener:noop,requestAnimationFrame:noop,setInterval:noop,clearInterval:noop,setTimeout:noop,clearTimeout:noop,
    localStorage:{getItem:()=>null,setItem:noop}};
  ctx.window=ctx;vm.createContext(ctx);
  for(const s of SCRIPTS)s.runInContext(ctx);
  vm.runInContext(`
    hud=burst=ring=thud=boomNoise=()=>{};
    let result=null;
    finish=out=>{run=false;result=out};
    globalThis.api={
      start(mode,list,send){
        net={host:true,server:false,mode,events:[],acc:0,seq:0,inAt:0,send,fast:send};
        players=list.map((l,i)=>makeDriver(i,l));
        if(players[1]){const g=mode==='pvp'?220:60;players[0].x=-g;players[1].x=g;if(mode==='pvp'){players[0].a=0;players[1].a=Math.PI}}
        me={x:0,y:0,pid:-9,hp:1,pts:0};foes=[];bits=[];marks=[];rings=[];wave=1;nid=0;result=null;run=true;spawn();
      },
      intent(i,m){if(run&&players[i])applyIntent(players[i],m)},
      step(dt){
        for(const p of players)if(Date.now()-(p.ackAt||0)>500)p.ix=p.iy=0;
        const lead=players.find(p=>p.hp>0)||players[0];me.x=lead.x;me.y=lead.y;me.hp=1; // spawn point only
        net.inAt=Date.now();update(dt);
        return result;
      },
      state:()=>({wave,players:players.map(p=>({pts:p.pts,kills:p.kills,hp:p.hp,x:p.x,y:p.y}))})
    };`,ctx);
  return ctx.api;
}

/* ---- accounts and results ---- */
async function whoIs(token){
  if(!SB||typeof token!=='string'||token.length>4000)return null;
  try{
    const r=await fetch(SB+'/auth/v1/user',{headers:{apikey:ANON,Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)});
    if(!r.ok)return null;const u=await r.json();
    return {id:u.id,name:String(u.user_metadata?.name||'Driver').slice(0,16)};
  }catch(e){return null}
}
async function record(body){
  if(!SB||!SERVICE)return false;
  const headers={apikey:SERVICE,'Content-Type':'application/json'};
  if(SERVICE.startsWith('eyJ'))headers.Authorization='Bearer '+SERVICE;
  for(let i=0;i<3;i++){ // safe to retry: the database ignores a repeat of the same match and player
    try{
      const r=await fetch(SB+'/rest/v1/rpc/record_result',{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
      if(r.ok)return true;console.error('record_result',r.status,await r.text());
    }catch(e){console.error('record_result',e.message)}
    await new Promise(r=>setTimeout(r,1000*(i+1)));
  }
  return false;
}

/* ---- rooms ---- */
const ABC='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode=()=>{let c;do c=Array.from({length:6},()=>ABC[crypto.randomInt(ABC.length)]).join('');while(rooms.has(c));return c};
const send=(p,m)=>p&&p.ws&&p.ws.send(typeof m==='string'?m:JSON.stringify(m));
const broadcast=(room,m)=>room.seats.forEach(p=>send(p,m));
const tellRoom=room=>broadcast(room,{t:'room',mode:room.mode,players:room.seats.filter(Boolean).length,names:room.seats.map(p=>p&&p.name)});
const card=p=>({vehicle:p.vehicle,perks:p.perks,name:p.name});

function close(room){clearInterval(room.loop);rooms.delete(room.code)}
function start(room){
  const seats=room.seats.filter(Boolean);
  if(room.game||seats.length<(room.mode==='solo'?1:2)||seats.some(p=>!p.ws))return;
  if(room.mode==='solo'&&seats.length!==1)return;
  room.id=crypto.randomUUID();room.startedAt=Date.now();room.game=engine();
  room.game.start(room.mode,room.seats.filter(Boolean).map(card),m=>broadcast(room,m));
  room.seats.forEach((p,slot)=>send(p,{t:'start',mode:room.mode,slot,list:seats.map(card)}));
  let last=performance.now();
  room.loop=setInterval(()=>{
    try{
      const now=performance.now(),dt=Math.min((now-last)/1000,.033);last=now;
      const out=room.game.step(dt);
      if(out)end(room,out);else if(Date.now()-room.startedAt>MATCH_MAX_MS)end(room,{winner:-1});
    }catch(e){console.error(e);broadcast(room,{t:'void',why:'Server error. Match cancelled.'});stop(room)}
  },1000/60);
}
function stop(room){clearInterval(room.loop);room.game=null;room.idle=Date.now()}
function end(room,out,quitter){
  const state=room.game.state(),mode=room.mode,id=room.id,seats=[...room.seats];
  stop(room);
  broadcast(room,{t:'end',out,wave:state.wave,stats:state.players});
  const pvp=mode==='pvp',ids=seats.map(p=>p&&p.user&&p.user.id);
  // a versus match counts only between two different signed-in accounts
  const rankedPvp=!pvp||(ids[0]&&ids[1]&&ids[0]!==ids[1]);
  seats.forEach(async(p,i)=>{
    if(!p)return;
    if(!p.user)return send(p,{t:'saved',text:SB?'Sign in under Leaderboard to get ranked.':''});
    if(!rankedPvp||(pvp&&out.winner<0))return send(p,{t:'saved',text:'Not ranked (draw, or both players need their own account).'});
    const s=state.players[i];
    const ok=await record({p_match:id,p_user:p.user.id,p_name:p.user.name,p_mode:mode,p_score:Math.round(s.pts),p_wave:state.wave,p_kills:s.kills,
      p_won:pvp?out.winner===i:state.wave>=4});
    send(p,{t:'saved',text:ok?'Ranked result saved.':'Result could not be saved.'});
  });
  if(quitter!==undefined)remove(room,quitter);
}
function remove(room,slot){
  const p=room.seats[slot];if(!p)return;
  room.seats[slot]=null;
  if(!room.seats.some(Boolean))return close(room);
  // keep the remaining player in seat 0 so they control the lobby
  if(!room.seats[0]){room.seats=[room.seats[1],null];send(room.seats[0],{t:'joined',code:room.code,slot:0,resume:room.seats[0].resume})}
  room.idle=Date.now();tellRoom(room);
}
function quit(room,slot){
  if(!room.game)return remove(room,slot);
  const other=room.seats[1-slot];
  if(room.mode==='pvp'&&other)return end(room,{winner:1-slot},slot);      // leaving a versus match is a loss
  if(!other||!other.ws)return end(room,{winner:null},slot);               // solo/co-op: record the run so far
  broadcast(room,{t:'void',why:'Your partner left. No result was recorded.'});stop(room);remove(room,slot);
}
setInterval(()=>{for(const room of rooms.values())if(!room.game&&Date.now()-room.idle>IDLE_MS){broadcast(room,{t:'error',why:'Room expired.'});close(room)}},30e3);

/* ---- protocol ---- */
function client(ws,ip){
  let room=null,me=null,budget=120,busy=false;
  const refill=setInterval(()=>budget=120,1000);
  const seat=()=>room?room.seats.indexOf(me):-1;
  const fail=why=>{ws.send(JSON.stringify({t:'error',why}));ws.close()};
  ws.onmessage=async text=>{
    if(--budget<0)return ws.close();
    let m;try{m=JSON.parse(text)}catch(e){return ws.close()}
    if(!m||typeof m!=='object')return;
    if(!room){
      if(busy)return;busy=true;
      if(m.t==='resume'){
        const r=rooms.get(String(m.code)),p=r&&r.seats.find(x=>x&&x.resume===m.resume);
        if(!p)return fail('That match is over.');
        if(p.ws)p.ws.close();
        room=r;me=p;p.ws=ws;clearTimeout(p.gone);
        send(p,{t:'joined',code:r.code,slot:seat(),resume:p.resume});tellRoom(r);
        if(!r.game&&m.running)send(p,{t:'void',why:'The match ended while you were disconnected.'});
        return;
      }
      if(m.t!=='create'&&m.t!=='join')return ws.close();
      const user=await whoIs(m.auth);
      if(ws.closed)return;
      const p={ws,user,resume:crypto.randomUUID(),name:user?user.name:String(m.name||'Rival').slice(0,16),
        vehicle:String(m.vehicle),perks:Array.isArray(m.perks)?m.perks.slice(0,3).map(String):[]};
      if(m.t==='create'){
        if(rooms.size>=MAX_ROOMS)return fail('Server is full. Try again shortly.');
        const mode=['solo','coop','pvp'].includes(m.mode)?m.mode:'coop';
        room={code:newCode(),mode,seats:[p,null],idle:Date.now(),game:null};rooms.set(room.code,room);
      }else{
        const r=rooms.get(String(m.code));
        if(!r||r.mode==='solo')return fail('No room with that code.');
        if(r.seats[0]&&r.seats[1])return fail('That room is full.');
        room=r;r.seats[r.seats[0]?1:0]=p;
      }
      me=p;send(p,{t:'joined',code:room.code,slot:seat(),resume:p.resume});tellRoom(room);
      if(room.mode==='solo')start(room);
      return;
    }
    const slot=seat();if(slot<0)return;
    if(m.t==='bye'){quit(room,slot);room=null;ws.close()}
    else if(m.t==='mode'&&slot===0&&!room.game&&room.mode!=='solo'&&(m.mode==='coop'||m.mode==='pvp')){room.mode=m.mode;tellRoom(room)}
    else if(m.t==='start'&&slot===0)start(room);
    else if((m.t==='in'||m.t==='perk')&&room.game)room.game.intent(slot,m);
    else if(m.t==='ping')ws.send('{"t":"ping"}');
  };
  ws.onclose=()=>{
    clearInterval(refill);perIp.set(ip,perIp.get(ip)-1);if(!perIp.get(ip))perIp.delete(ip);
    const r=room,p=me;if(!r||!p||p.ws!==ws||rooms.get(r.code)!==r)return;
    p.ws=null;
    p.gone=setTimeout(()=>{const i=r.seats.indexOf(p);if(i>=0&&!p.ws&&rooms.get(r.code)===r)quit(r,i)},GRACE_MS);
  };
}

/* ---- minimal WebSocket (text frames, small messages only) ---- */
function wrap(sock){
  let buf=Buffer.alloc(0);
  const frame=(op,data)=>{
    const n=data.length,h=n<126?Buffer.from([128|op,n]):n<65536?Buffer.from([128|op,126,n>>8,n&255]):null;
    if(h&&!sock.destroyed&&sock.writableLength<262144)sock.write(Buffer.concat([h,data]));
  };
  const ws={closed:false,onmessage(){},onclose(){},send:t=>frame(1,Buffer.from(t)),close(){if(!ws.closed){frame(8,Buffer.alloc(0));sock.end();done()}}};
  const done=()=>{if(ws.closed)return;ws.closed=true;sock.destroySoon();ws.onclose()};
  sock.on('data',d=>{
    buf=Buffer.concat([buf,d]);
    while(!ws.closed&&buf.length>=2){
      const op=buf[0]&15,masked=buf[1]&128;let n=buf[1]&127,at=2;
      if(n===126){if(buf.length<4)return;n=buf.readUInt16BE(2);at=4}
      if(!masked||!(buf[0]&128)||n===127||n>8192)return ws.close();
      if(buf.length<at+4+n)return;
      const mask=buf.subarray(at,at+4),data=Buffer.from(buf.subarray(at+4,at+4+n));
      for(let i=0;i<n;i++)data[i]^=mask[i&3];
      buf=buf.subarray(at+4+n);
      if(op===1)Promise.resolve(ws.onmessage(data.toString())).catch(e=>{console.error(e);ws.close()});
      else if(op===9)frame(10,data);else if(op===8)ws.close();else if(op!==10)ws.close();
    }
  });
  sock.on('error',done);sock.on('close',done);
  sock.setNoDelay(true);sock.setTimeout(30e3,()=>ws.close());
  return ws;
}

const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  if(url==='/health')return res.end('ok '+rooms.size);
  if(url!=='/'&&url!=='/wreck-yard.html'){res.writeHead(404);return res.end()}
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});res.end(PAGE);
});
server.on('upgrade',(req,sock)=>{
  const key=req.headers['sec-websocket-key'],origin=req.headers.origin;
  // behind a hosting proxy the real address is the last x-forwarded-for entry
  const ip=String(req.headers['x-forwarded-for']||sock.remoteAddress).split(',').pop().trim();
  let same=false;try{same=!origin||new URL(origin).host===req.headers.host}catch(e){}
  if(req.url!=='/ws'||!key||!same||(perIp.get(ip)||0)>=MAX_PER_IP)return sock.destroy();
  perIp.set(ip,(perIp.get(ip)||0)+1);
  const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  client(wrap(sock),ip);
});
server.listen(PORT,()=>console.log('Wreck Yard server on port '+PORT+(SB&&SERVICE?' (ranking on)':' (ranking off: set SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY)')));
