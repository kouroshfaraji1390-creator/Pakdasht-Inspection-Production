import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = 18000 + Math.floor(Math.random() * 1000);
const dir = await mkdtemp(join(tmpdir(), 'pakdasht-test-'));
const dbFile = join(dir, 'test.sqlite');
let child;

const base = `http://127.0.0.1:${port}`;
async function request(path, options={}) {
  const headers = {'Content-Type':'application/json', ...(options.headers||{})};
  const r = await fetch(base + path, {...options, headers});
  const d = r.status === 204 ? null : await r.json().catch(()=>({}));
  return {r,d};
}
async function register({username, role='INSPECTOR', organizationName='سازمان آزمون X', presidentCode, position}) {
  position = position || (role==='MANAGER'?'UNION_PRESIDENT':'UNION_INSPECTOR');
  return request('/api/auth/register',{method:'POST',body:JSON.stringify({
    firstName:role==='MANAGER'?'مدیر':'بازرس', lastName:username,
    mobile:'09120000000', username, password:'Integration-Password-2026!', organizationName,
    role, position, presidentCode: presidentCode ?? (role==='MANAGER' ? 'aaa123' : undefined)
  })});
}
async function login(username) {
  const password='Integration-Password-2026!';
  const {r,d}=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username,password})});
  assert.equal(r.status,200);
  const set=r.headers.get('set-cookie');
  assert.match(set,/session_token=.*HttpOnly/);
  return set.split(';')[0];
}
async function authRequest(cookie,path,options={}) {
  return request(path,{...options,headers:{...(options.headers||{}),Cookie:cookie}});
}
function point(i){return {latitude:35.4700+i*0.0002,longitude:51.6800+i*0.0002,accuracy:8,timestamp:new Date(Date.now()+i*1000).toISOString()};}

before(async () => {
  child = spawn(process.execPath, ['api/server.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {...process.env, NODE_ENV:'development', PORT:String(port), DB_FILE:dbFile, ALLOW_REGISTRATION:'true', AUTH_RATE_LIMIT_MAX:'500', RATE_LIMIT_MAX:'1000'},
    stdio:['ignore','pipe','pipe']
  });
  await new Promise((resolve,reject)=>{ const timer=setTimeout(()=>reject(new Error('server start timeout')),5000); child.stdout.on('data',d=>{if(String(d).includes('Pakdasht Inspection listening on')){clearTimeout(timer);resolve();}}); child.on('error',reject); });
});
after(async()=>{child?.kill('SIGTERM');await rm(dir,{recursive:true,force:true});});

test('health endpoint reports a live development database', async()=>{
  const {r,d}=await request('/api/health'); assert.equal(r.status,200); assert.equal(d.ok,true); assert.equal(d.database,'sqlite');
});

test('login establishes an HttpOnly session cookie and me authenticates with it', async()=>{
  assert.equal((await register({username:'session.manager',role:'MANAGER',organizationName:'سازمان نشست X'})).r.status,201);
  const cookie=await login('session.manager');
  const {r,d}=await authRequest(cookie,'/api/auth/me'); assert.equal(r.status,200); assert.equal(d.user.role,'MANAGER');
});

test('cross-origin API requests are rejected when origin is not allow-listed', async()=>{
  const {r}=await request('/api/health',{headers:{Origin:'https://evil.example'}}); assert.equal(r.status,403);
});

test('mission lifecycle keeps one ACTIVE mission, attaches tracking to it, completes it, then allows a new mission', async()=>{
  const reg=await register({username:'mission.inspector',organizationName:'سازمان مأموریت X'}); assert.equal(reg.r.status,201);
  const cookie=await login('mission.inspector');
  const start1=await authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))});
  assert.equal(start1.r.status,201);
  const mission1=start1.d.id;
  const startAgain=await authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(1))});
  assert.equal(startAgain.r.status,409); assert.equal(startAgain.d.error,'ACTIVE_MISSION_EXISTS'); assert.equal(startAgain.d.missionId,mission1);
  for(let i=1;i<=100;i++){
    const t=await authRequest(cookie,`/api/missions/${mission1}/track`,{method:'POST',body:JSON.stringify(point(i))});
    assert.equal(t.r.status,201); assert.equal(t.d.accepted,true);
  }
  const list1=await authRequest(cookie,'/api/missions');
  assert.equal(list1.r.status,200); assert.equal(list1.d.items.filter(m=>m.status==='ACTIVE').length,1); assert.equal(list1.d.items.length,1);
  const route1=await authRequest(cookie,`/api/route/${mission1}`); assert.equal(route1.r.status,200); assert.equal(route1.d.points.length,101);
  assert.deepEqual(route1.d.points.map(p=>p.seq),Array.from({length:101},(_,i)=>i));
  assert.equal(route1.d.points[0].accuracy,8);
  const end=await authRequest(cookie,`/api/missions/${mission1}/end`,{method:'POST',body:JSON.stringify(point(6))}); assert.equal(end.r.status,200);
  const list2=await authRequest(cookie,'/api/missions'); assert.equal(list2.d.items.find(m=>m.id===mission1).status,'COMPLETED'); assert.equal(list2.d.items.filter(m=>m.status==='ACTIVE').length,0);
  const start2=await authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(7))}); assert.equal(start2.r.status,201); assert.notEqual(start2.d.id,mission1);
});

test('concurrent START requests cannot create duplicate ACTIVE missions', async()=>{
  const reg=await register({username:'concurrent.inspector',organizationName:'سازمان همزمانی X'}); assert.equal(reg.r.status,201);
  const cookie=await login('concurrent.inspector');
  const results=await Promise.all([
    authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}),
    authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(1))})
  ]);
  assert.equal(results.filter(x=>x.r.status===201).length,1);
  assert.equal(results.filter(x=>x.r.status===409).length,1);
  const list=await authRequest(cookie,'/api/missions');
  assert.equal(list.d.items.filter(m=>m.status==='ACTIVE').length,1);
});

test('same normalized organization name reuses one organization and Manager sees its inspectors only', async()=>{
  const org='اتحادیه پوشاک مشترک';
  assert.equal((await register({username:'orgx.manager',role:'MANAGER',organizationName:org})).r.status,201);
  assert.equal((await register({username:'orgx.inspector1',organizationName:org})).r.status,201);
  assert.equal((await register({username:'orgx.inspector2',organizationName:`  ${org}  `})).r.status,201);
  assert.equal((await register({username:'orgx.inspector3',organizationName:org.replace(' ','  ')})).r.status,201);
  const managerCookie=await login('orgx.manager');
  const managerMe=await authRequest(managerCookie,'/api/auth/me');
  const employeeList=await authRequest(managerCookie,'/api/employees');
  assert.equal(employeeList.r.status,200); assert.equal(employeeList.d.items.length,3);
  const ids=employeeList.d.items.map(x=>x.id); assert.equal(new Set(ids).size,3);
  assert.ok(employeeList.d.items.every(x=>x.role==='INSPECTOR'));
  const inspectorOrgIds=await Promise.all(['orgx.inspector1','orgx.inspector2','orgx.inspector3'].map(async username=>(await authRequest(await login(username),'/api/auth/me')).d.user.organizationId));
  assert.equal(new Set([managerMe.d.user.organizationId,...inspectorOrgIds]).size,1);

  assert.equal((await register({username:'orgy.manager',role:'MANAGER',organizationName:'سازمان Y'})).r.status,201);
  assert.equal((await register({username:'orgy.inspector',organizationName:'سازمان Y'})).r.status,201);
  const yCookie=await login('orgy.inspector');
  const yStart=await authRequest(yCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))});
  assert.equal(yStart.r.status,201);
  const crossRoute=await authRequest(managerCookie,`/api/route/${yStart.d.id}`);
  assert.equal(crossRoute.r.status,404);
  const yManagerCookie=await login('orgy.manager');
  const yEmployees=await authRequest(yManagerCookie,'/api/employees');
  assert.equal(yEmployees.r.status,200); assert.equal(yEmployees.d.items.length,1);
  assert.equal(managerMe.d.user.organizationId, (await authRequest(managerCookie,'/api/auth/me')).d.user.organizationId);
});

test('historical route UI builds its polyline from ordered GPS points and does not use start-to-end fallback', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function drawHistoricalRouteMap'),source.indexOf('function requestLocation'));
  assert.match(fn,/valid\.map\(p=>/);
  assert.match(fn,/const xy=valid\.map/);
  assert.match(fn,/<polyline points=\"\$\{xy\.map/);
  assert.doesNotMatch(fn,/start_latitude.*end_latitude/);
});

test('Manager can retrieve an inspector mission route as the real ordered GPS points', async()=>{
  const org='سازمان مسیر تاریخی';
  assert.equal((await register({username:'route.manager',role:'MANAGER',organizationName:org})).r.status,201);
  assert.equal((await register({username:'route.inspector',organizationName:org})).r.status,201);
  const inspectorCookie=await login('route.inspector');
  const managerCookie=await login('route.manager');
  const start=await authRequest(inspectorCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(start.r.status,201);
  const missionId=start.d.id;
  const routePoints=[
    {latitude:35.4710,longitude:51.6805,accuracy:8,timestamp:new Date(Date.now()+1000).toISOString()},
    {latitude:35.4715,longitude:51.6810,accuracy:8,timestamp:new Date(Date.now()+2000).toISOString()},
    {latitude:35.4710,longitude:51.6830,accuracy:8,timestamp:new Date(Date.now()+3000).toISOString()},
    {latitude:35.4725,longitude:51.6840,accuracy:8,timestamp:new Date(Date.now()+4000).toISOString()},
    {latitude:35.4740,longitude:51.6820,accuracy:8,timestamp:new Date(Date.now()+5000).toISOString()}
  ];
  for(const p of routePoints){const r=await authRequest(inspectorCookie,`/api/missions/${missionId}/track`,{method:'POST',body:JSON.stringify(p)});assert.equal(r.r.status,201)}
  const route=await authRequest(managerCookie,`/api/route/${missionId}`);
  assert.equal(route.r.status,200); assert.equal(route.d.points.length,6); assert.deepEqual(route.d.points.map(p=>p.seq),[0,1,2,3,4,5]);
  assert.deepEqual(route.d.points.map(p=>[p.latitude,p.longitude]),[[point(0).latitude,point(0).longitude],...routePoints.map(p=>[p.latitude,p.longitude])]);
  assert.equal(route.d.points[0].accuracy,8);
  assert.equal(route.d.mission.inspector_organization_name,org);
});

test('president registration requires the invite code; inspectors do not', async()=>{
  const noCode=await register({username:'gate.nocode',role:'MANAGER',organizationName:'سازمان کد X',presidentCode:''});
  assert.equal(noCode.r.status,403); assert.equal(noCode.d.error,'PRESIDENT_CODE_REQUIRED');
  const wrong=await register({username:'gate.wrong',role:'MANAGER',organizationName:'سازمان کد X',presidentCode:'nope'});
  assert.equal(wrong.r.status,403); assert.equal(wrong.d.error,'PRESIDENT_CODE_REQUIRED');
  const ok=await register({username:'gate.ok',role:'MANAGER',organizationName:'سازمان کد X'});
  assert.equal(ok.r.status,201);
  const chamberNo=await register({username:'gate.chamber',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT',presidentCode:''});
  assert.equal(chamberNo.r.status,403); assert.equal(chamberNo.d.error,'PRESIDENT_CODE_REQUIRED');
  const insp=await register({username:'gate.inspector',organizationName:'سازمان کد X'});
  assert.equal(insp.r.status,201);
});

test('self-delete removes the account and its sessions', async()=>{
  assert.equal((await register({username:'selfdelete.user',organizationName:'سازمان حذف X'})).r.status,201);
  const cookie=await login('selfdelete.user');
  const del=await authRequest(cookie,'/api/auth/me',{method:'DELETE'});
  assert.equal(del.r.status,204);
  const meAfter=await authRequest(cookie,'/api/auth/me');
  assert.equal(meAfter.r.status,401);
  const loginAgain=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'selfdelete.user',password:'Integration-Password-2026!'})});
  assert.equal(loginAgain.r.status,401);
});

test('no demo accounts are seeded anymore', async()=>{
  for(const u of ['manager.demo','inspector.demo']){
    const {r}=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:u,password:'Integration-Manager-2026!'})});
    assert.equal(r.status,401);
  }
});

test('backup and restore are disabled without BACKUP_TOKEN', async()=>{
  const b=await request('/api/backup');
  assert.equal(b.r.status,404);
  const rs=await request('/api/restore',{method:'POST',body:'x'});
  assert.equal(rs.r.status,404);
});

test('chamber president sees the inspection-responsible person too', async()=>{
  assert.equal((await register({username:'ch.sees.resp',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'ch.resp',role:'MANAGER',organizationName:'اتاق اصناف',position:'INSPECTION_RESPONSIBLE'})).r.status,201);
  const cookie=await login('ch.sees.resp');
  const list=await authRequest(cookie,'/api/employees');
  assert.equal(list.r.status,200);
  assert.ok(list.d.items.some(x=>x.username==='ch.resp'));
});

test('role dropdown does not rebuild itself on role change (no snap-back)', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(source,/\$\('#f8'\)\.onchange=toggleCodeField/);
  assert.doesNotMatch(source,/\$\('#f8'\)\.onchange=roleOptions/);
  assert.match(source,/\$\('#f7'\)\.onchange=roleOptions/);
});

test('round-2: registration needs no personnel code and accepts any password', async()=>{
  const res=await request('/api/auth/register',{method:'POST',body:JSON.stringify({firstName:'بازرس',lastName:'r2nopc',mobile:'09120000001',username:'r2.nopc',password:'123',organizationName:'سازمان دور ۲',role:'INSPECTOR',position:'UNION_INSPECTOR'})});
  assert.equal(res.r.status,201);
  assert.equal(res.d.user.personnelCode,'');
  const loginRes=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'r2.nopc',password:'123'})});
  assert.equal(loginRes.r.status,200);
  const freshUnion=await register({username:'r2.freshunion',organizationName:'اتحادیه تازه‌تأسیس'});
  assert.equal(freshUnion.r.status,201);
  assert.equal(freshUnion.d.user.organizationName,'اتحادیه تازه‌تأسیس');
});

test('round-2: register form has no personnel field and offers all unions', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/کد پرسنلی/);
  assert.doesNotMatch(source,/personnelCode/);
  assert.doesNotMatch(source,/WEAK_PASSWORD/);
  assert.doesNotMatch(source,/f3/);
  assert.match(source,/id="orgList"/);
  assert.match(source,/اتحادیه املاک/);
  assert.match(source,/اتحادیه موبایل فروشان و فناوران/);
  assert.match(source,/اتحادیه نانوایان/);
  assert.match(source,/اتحادیه چوب و دکوراسیون داخلی/);
  assert.match(source,/اتاق اصناف/);
});

test('missions get sequential per-org codes and point counts', async()=>{
  assert.equal((await register({username:'code.inspector',organizationName:'سازمان کد مأموریت'})).r.status,201);
  const cookie=await login('code.inspector');
  const s1=await authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(s1.r.status,201);
  await authRequest(cookie,`/api/missions/${s1.d.id}/track`,{method:'POST',body:JSON.stringify(point(1))});
  await authRequest(cookie,`/api/missions/${s1.d.id}/track`,{method:'POST',body:JSON.stringify(point(2))});
  const e1=await authRequest(cookie,`/api/missions/${s1.d.id}/end`,{method:'POST',body:JSON.stringify(point(3))}); assert.equal(e1.r.status,200);
  const s2=await authRequest(cookie,'/api/missions',{method:'POST',body:JSON.stringify(point(4))}); assert.equal(s2.r.status,201);
  const list=await authRequest(cookie,'/api/missions');
  assert.equal(list.r.status,200);
  const byId=Object.fromEntries(list.d.items.map(m=>[m.id,m]));
  assert.equal(byId[s1.d.id].code,'M-101');
  assert.equal(byId[s1.d.id].point_count,4);
  assert.equal(byId[s2.d.id].code,'M-102');
  assert.equal(byId[s2.d.id].point_count,1);
});

test('round-3: register form offers exactly the 18 official unions in order', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  const dl=source.match(/<datalist id="orgList">(.*?)<\/datalist>/s)[1];
  const values=[...dl.matchAll(/value="([^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(values,['اتاق اصناف','اتحادیه پوشاک','اتحادیه چوب و دکوراسیون داخلی','اتحادیه موبایل فروشان و فناوران','اتحادیه میوه و تره\u200cبار','اتحادیه طلا و جواهرات','اتحادیه نانوایان','اتحادیه تالار و رستوران داران','اتحادیه مکانیسین','اتحادیه فلز تراشان','اتحادیه الکتریکی','اتحادیه تزریق پلاستیک','اتحادیه آرایشگران مردانه','اتحادیه کامیون داران','اتحادیه مصالح فروشان','اتحادیه خوار و بار','اتحادیه املاک','اتحادیه توریستی']);
  assert.doesNotMatch(source,/اتحادیه نمونه پاکدشت/);
  assert.doesNotMatch(source,/اتحادیه فرش/);
  assert.doesNotMatch(source,/نانوایان و قنادان/);
});

test('round-3: chamber president sees everyone with org tags; resp sees only chamber inspectors; union president sees only own', async()=>{
  const orgA='اتحادیه نانوایان';
  const orgB='اتحادیه پوشاک';
  assert.equal((await register({username:'sc.chpres',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'sc.resp',role:'MANAGER',organizationName:'اتاق اصناف',position:'INSPECTION_RESPONSIBLE'})).r.status,201);
  assert.equal((await register({username:'sc.chinsp',organizationName:'اتاق اصناف',position:'CHAMBER_INSPECTOR'})).r.status,201);
  assert.equal((await register({username:'sc.apres',role:'MANAGER',organizationName:orgA})).r.status,201);
  assert.equal((await register({username:'sc.ainsp1',organizationName:orgA})).r.status,201);
  assert.equal((await register({username:'sc.ainsp2',organizationName:orgA})).r.status,201);
  assert.equal((await register({username:'sc.bpres',role:'MANAGER',organizationName:orgB})).r.status,201);
  assert.equal((await register({username:'sc.binsp',organizationName:orgB})).r.status,201);
  const chCookie=await login('sc.chpres');
  const chList=await authRequest(chCookie,'/api/employees');
  assert.equal(chList.r.status,200);
  const mine=chList.d.items.filter(x=>x.username.startsWith('sc.'));
  assert.equal(mine.length,7);
  assert.ok(mine.every(x=>x.organizationName&&x.roleLabel));
  assert.equal(mine.filter(x=>x.organizationName===orgA).length,3);
  assert.equal(mine.filter(x=>x.organizationName===orgB).length,2);
  assert.ok(mine.some(x=>x.username==='sc.resp'&&x.roleLabel==='مسئول بازرسی'));
  const respCookie=await login('sc.resp');
  const respList=await authRequest(respCookie,'/api/employees');
  assert.equal(respList.r.status,200); assert.ok(respList.d.items.length>=1);
  assert.ok(respList.d.items.every(x=>x.position==='CHAMBER_INSPECTOR'&&x.organizationName==='اتاق اصناف'));
  assert.ok(respList.d.items.some(x=>x.username==='sc.chinsp'));
  const aCookie=await login('sc.apres');
  const aList=await authRequest(aCookie,'/api/employees');
  assert.equal(aList.r.status,200); assert.equal(aList.d.items.length,2);
  assert.ok(aList.d.items.every(x=>x.organizationName===orgA));
  const aInsp=await login('sc.ainsp1');
  const aStart=await authRequest(aInsp,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(aStart.r.status,201);
  const bInsp=await login('sc.binsp');
  const bStart=await authRequest(bInsp,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(bStart.r.status,201);
  const cInsp=await login('sc.chinsp');
  const cStart=await authRequest(cInsp,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(cStart.r.status,201);
  const chMon=await authRequest(chCookie,'/api/monitoring');
  assert.equal(chMon.r.status,200);
  const chMine=chMon.d.items.filter(x=>[orgA,orgB,'اتاق اصناف'].includes(x.organization_name));
  assert.equal(chMine.length,3);
  assert.ok(chMon.d.items.every(x=>x.roleLabel&&x.organization_name));
  assert.equal(new Set(chMine.map(x=>x.organization_name)).size,3);
  const respMon=await authRequest(respCookie,'/api/monitoring');
  assert.equal(respMon.r.status,200); assert.ok(respMon.d.items.length>=1);
  assert.ok(respMon.d.items.every(x=>x.organization_name==='اتاق اصناف'));
  const cMe=await authRequest(cInsp,'/api/auth/me');
  assert.ok(respMon.d.items.some(x=>x.inspector_id===cMe.d.user.id));
  const aMon=await authRequest(aCookie,'/api/monitoring');
  assert.equal(aMon.r.status,200); assert.equal(aMon.d.items.length,1);
  assert.equal(aMon.d.items[0].organization_name,orgA);
});

test('round-3: missions, route and reports carry inspector name, role and union; end point is saved', async()=>{
  const org='اتحادیه نانوایان';
  assert.equal((await register({username:'tag.pres',role:'MANAGER',organizationName:org})).r.status,201);
  assert.equal((await register({username:'tag.insp',organizationName:org})).r.status,201);
  const iCookie=await login('tag.insp');
  const start=await authRequest(iCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(start.r.status,201);
  const mid=start.d.id;
  await authRequest(iCookie,`/api/missions/${mid}/track`,{method:'POST',body:JSON.stringify(point(1))});
  const shop=await authRequest(iCookie,'/api/shops',{method:'POST',body:JSON.stringify({name:'نانوایی تست',ownerName:'صاحب',mobile:'09120000000',nationalId:'',businessLicense:'HAS_LICENSE',category:'نانوایی',address:'',latitude:35.474,longitude:51.685,description:''})});
  assert.equal(shop.r.status,201);
  const insp=await authRequest(iCookie,'/api/inspections',{method:'POST',body:JSON.stringify({shopId:shop.d.id,missionId:mid,result:'NO_ISSUE',notes:''})});
  assert.equal(insp.r.status,201);
  const pCookie=await login('tag.pres');
  const missions=await authRequest(pCookie,'/api/missions');
  const m=missions.d.items.find(x=>x.id===mid);
  assert.equal(m.inspector_first_name,'بازرس'); assert.equal(m.inspector_organization_name,org); assert.equal(m.roleLabel,'بازرس اتحادیه');
  const route=await authRequest(pCookie,`/api/route/${mid}`);
  assert.equal(route.d.mission.inspector_organization_name,org);
  assert.equal(route.d.mission.roleLabel,'بازرس اتحادیه');
  assert.equal(route.d.points.length,2);
  assert.equal(route.d.points[0].accuracy,8);
  const rep=await authRequest(pCookie,'/api/reports');
  assert.equal(rep.d.inspections.length,1);
  assert.equal(rep.d.inspections[0].inspector_organization_name,org);
  assert.equal(rep.d.inspections[0].roleLabel,'بازرس اتحادیه');
  assert.equal(rep.d.inspections[0].shop_name,'نانوایی تست');
  assert.ok(rep.d.missions.some(x=>x.id===mid));
  assert.ok(rep.d.missions.every(x=>x.inspector_organization_name===org));
  const end=await authRequest(iCookie,`/api/missions/${mid}/end`,{method:'POST',body:JSON.stringify({...point(2),endTime:new Date().toISOString()})});
  assert.equal(end.r.status,200);
  const route2=await authRequest(pCookie,`/api/route/${mid}`);
  assert.equal(route2.d.points.length,3);
  assert.deepEqual([route2.d.points[0].latitude,route2.d.points[0].longitude],[point(0).latitude,point(0).longitude]);
  assert.deepEqual([route2.d.points[2].latitude,route2.d.points[2].longitude],[point(2).latitude,point(2).longitude]);
  assert.equal(route2.d.mission.status,'COMPLETED');
});

test('round-3: warnings cannot target another organization shop or mission', async()=>{
  assert.equal((await register({username:'warn.pres',role:'MANAGER',organizationName:'اتحادیه هشدار X'})).r.status,201);
  assert.equal((await register({username:'warn.insp',organizationName:'اتحادیه هشدار X'})).r.status,201);
  assert.equal((await register({username:'warn.other',organizationName:'اتحادیه هشدار Y'})).r.status,201);
  const iCookie=await login('warn.insp');
  const shop=await authRequest(iCookie,'/api/shops',{method:'POST',body:JSON.stringify({name:'واحد X',ownerName:'صاحب',mobile:'09120000000',nationalId:'',businessLicense:'HAS_LICENSE',category:'',address:'',latitude:35.474,longitude:51.685,description:''})});
  assert.equal(shop.r.status,201);
  const start=await authRequest(iCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(start.r.status,201);
  const oCookie=await login('warn.other');
  const oStart=await authRequest(oCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(oStart.r.status,201);
  const bad=await authRequest(oCookie,'/api/warnings',{method:'POST',body:JSON.stringify({shopId:shop.d.id,missionId:oStart.d.id,reason:'تست',description:''})});
  assert.equal(bad.r.status,400); assert.equal(bad.d.error,'INVALID_RELATION');
  const ok=await authRequest(iCookie,'/api/warnings',{method:'POST',body:JSON.stringify({shopId:shop.d.id,missionId:start.d.id,reason:'تست',description:''})});
  assert.equal(ok.r.status,201);
});

test('round-3: president code is a register-time gate only; login never asks for it', async()=>{
  assert.equal((await register({username:'gate.login',role:'MANAGER',organizationName:'سازمان ورود X'})).r.status,201);
  const {r,d}=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'gate.login',password:'Integration-Password-2026!'})});
  assert.equal(r.status,200);
  assert.equal(d.user.position,'UNION_PRESIDENT');
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  const li=source.indexOf('function login');
  const loginFn=source.slice(li,source.indexOf('\nfunction ',li+1));
  assert.doesNotMatch(loginFn,/presidentCode/);
  assert.doesNotMatch(loginFn,/کد دعوت/);
});

test('round-3: chamber president can ban, unban and delete accounts; guards hold', async()=>{
  assert.equal((await register({username:'adm.chamber',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'adm.chamber2',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'adm.unionpres',role:'MANAGER',organizationName:'اتحادیه مدیریت X'})).r.status,201);
  assert.equal((await register({username:'adm.insp',organizationName:'اتحادیه مدیریت X'})).r.status,201);
  assert.equal((await register({username:'adm.insp2',organizationName:'اتحادیه مدیریت X'})).r.status,201);
  const chCookie=await login('adm.chamber');
  const chMe=await authRequest(chCookie,'/api/auth/me');
  const chId=chMe.d.user.id;
  const ch2Cookie=await login('adm.chamber2');
  const ch2Me=await authRequest(ch2Cookie,'/api/auth/me');
  const ch2Id=ch2Me.d.user.id;
  const list=await authRequest(chCookie,'/api/employees');
  const byName=Object.fromEntries(list.d.items.map(x=>[x.username,x]));
  const inspId=byName['adm.insp'].id, insp2Id=byName['adm.insp2'].id;
  const upCookie=await login('adm.unionpres');
  const forbidden=await authRequest(upCookie,`/api/employees/${inspId}/ban`,{method:'POST'});
  assert.equal(forbidden.r.status,403);
  const inspForbidden=await authRequest(await login('adm.insp'),`/api/employees/${insp2Id}/ban`,{method:'POST'});
  assert.equal(inspForbidden.r.status,403);
  const selfBan=await authRequest(chCookie,`/api/employees/${chId}/ban`,{method:'POST'});
  assert.equal(selfBan.r.status,403); assert.equal(selfBan.d.error,'CANNOT_MANAGE_SELF');
  const presBan=await authRequest(chCookie,`/api/employees/${ch2Id}/ban`,{method:'POST'});
  assert.equal(presBan.r.status,403); assert.equal(presBan.d.error,'CANNOT_MANAGE_PRESIDENT');
  const inspCookie=await login('adm.insp');
  const ban=await authRequest(chCookie,`/api/employees/${inspId}/ban`,{method:'POST'});
  assert.equal(ban.r.status,200); assert.equal(ban.d.banned,true);
  const badLogin=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'adm.insp',password:'Integration-Password-2026!'})});
  assert.equal(badLogin.r.status,403); assert.equal(badLogin.d.error,'ACCOUNT_BANNED');
  const wrongPass=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'adm.insp',password:'wrong'})});
  assert.equal(wrongPass.r.status,401);
  const meAfterBan=await authRequest(inspCookie,'/api/auth/me');
  assert.equal(meAfterBan.r.status,401);
  const list2=await authRequest(chCookie,'/api/employees');
  assert.equal(list2.d.items.find(x=>x.username==='adm.insp').banned,true);
  const unban=await authRequest(chCookie,`/api/employees/${inspId}/unban`,{method:'POST'});
  assert.equal(unban.r.status,200); assert.equal(unban.d.banned,false);
  const goodLogin=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'adm.insp',password:'Integration-Password-2026!'})});
  assert.equal(goodLogin.r.status,200);
  const del=await authRequest(chCookie,`/api/employees/${insp2Id}`,{method:'DELETE'});
  assert.equal(del.r.status,204);
  const goneLogin=await request('/api/auth/login',{method:'POST',body:JSON.stringify({username:'adm.insp2',password:'Integration-Password-2026!'})});
  assert.equal(goneLogin.r.status,401);
  const list3=await authRequest(chCookie,'/api/employees');
  assert.ok(!list3.d.items.some(x=>x.username==='adm.insp2'));
  const selfDel=await authRequest(chCookie,`/api/employees/${chId}`,{method:'DELETE'});
  assert.equal(selfDel.r.status,403);
  const missing=await authRequest(chCookie,'/api/employees/nonexistent-id/ban',{method:'POST'});
  assert.equal(missing.r.status,404);
});

test('round-3: admin delete is blocked when the account owns data; ban still works', async()=>{
  assert.equal((await register({username:'del.chamber',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'del.insp',organizationName:'اتحادیه حذف X'})).r.status,201);
  const iCookie=await login('del.insp');
  const shop=await authRequest(iCookie,'/api/shops',{method:'POST',body:JSON.stringify({name:'واحد حذف',ownerName:'صاحب',mobile:'09120000000',nationalId:'',businessLicense:'HAS_LICENSE',category:'',address:'',latitude:35.474,longitude:51.685,description:''})});
  assert.equal(shop.r.status,201);
  const chCookie=await login('del.chamber');
  const list=await authRequest(chCookie,'/api/employees');
  const inspId=list.d.items.find(x=>x.username==='del.insp').id;
  const del=await authRequest(chCookie,`/api/employees/${inspId}`,{method:'DELETE'});
  assert.equal(del.r.status,409); assert.equal(del.d.error,'ACCOUNT_HAS_DATA');
  const ban=await authRequest(chCookie,`/api/employees/${inspId}/ban`,{method:'POST'});
  assert.equal(ban.r.status,200); assert.equal(ban.d.banned,true);
  const stillThere=await authRequest(chCookie,'/api/employees');
  assert.ok(stillThere.d.items.some(x=>x.username==='del.insp'));
});

test('round-3: GPS accuracy is shown live and start/end markers are labeled on both maps', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(source,/enableHighAccuracy:true/);
  assert.match(source,/function updateGpsUi/);
  assert.match(source,/faAccuracy\(state\.myLocation/);
  assert.match(source,/accuracy-circle/);
  assert.match(source,/tagMarker\(valid\[0\],'start','شروع'\)/);
  assert.match(source,/tagMarker\(valid\[valid\.length-1\],'end','پایان'\)/);
  assert.match(source,/tag\(routePts\[0\]\.latitude,routePts\[0\]\.longitude,'start','شروع'\)/);
  assert.match(source,/tag\(routePts\[routePts\.length-1\]\.latitude,routePts\[routePts\.length-1\]\.longitude,'end','پایان'\)/);
  assert.match(source,/m\.latitude\?\?m\.start_latitude/);
  assert.match(source,/id="monOrg"/);
  assert.match(source,/gpsAccSummary\(d\.points\)/);
  assert.match(source,/state\.lastTrack/);
  const css=await readFile(new URL('../web/styles.css',import.meta.url),'utf8');
  assert.match(css,/\.marker\.start\{background:#16a34a\}/);
  assert.match(css,/\.marker-tag-label/);
  assert.match(css,/\.accuracy-circle/);
});

test('round-3: shops carry who registered them (name, role, union)', async()=>{
  assert.equal((await register({username:'cr.pres',role:'MANAGER',organizationName:'اتحادیه ثبت X'})).r.status,201);
  assert.equal((await register({username:'cr.insp',organizationName:'اتحادیه ثبت X'})).r.status,201);
  const iCookie=await login('cr.insp');
  const shop=await authRequest(iCookie,'/api/shops',{method:'POST',body:JSON.stringify({name:'واحد ثبت',ownerName:'صاحب',mobile:'09120000000',nationalId:'',businessLicense:'HAS_LICENSE',category:'',address:'',latitude:35.474,longitude:51.685,description:''})});
  assert.equal(shop.r.status,201);
  const pCookie=await login('cr.pres');
  const list=await authRequest(pCookie,'/api/shops');
  assert.equal(list.r.status,200);
  const row=list.d.items.find(x=>x.id===shop.d.id);
  assert.equal(row.created_by_first_name,'بازرس');
  assert.equal(row.created_by_last_name,'cr.insp');
  assert.equal(row.created_by_roleLabel,'بازرس اتحادیه');
  assert.equal(row.created_by_organization_name,'اتحادیه ثبت X');
  const rep=await authRequest(pCookie,'/api/reports');
  const repShop=rep.d.shops.find(x=>x.id===shop.d.id);
  assert.equal(repShop.created_by_first_name,'بازرس');
  assert.equal(repShop.created_by_organization_name,'اتحادیه ثبت X');
});

test('round-3: tidy UI — duplicate buttons removed; picker, registrar filter and per-inspector map exist', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  // removed duplicates: dashboard start button, shops-page add button
  assert.doesNotMatch(source,/id="start"/);
  assert.doesNotMatch(source,/id="newShop"/);
  // shop picker: tap-to-place + GPS shortcut
  assert.match(source,/state\.addingShop=true;renderPage\(\)/);
  assert.match(source,/id="pickGps"/);
  assert.match(source,/id="pickCancel"/);
  assert.match(source,/shopModal\(\{lat:p\.coords\.latitude,lng:p\.coords\.longitude\}\)/);
  // shop form uses Kourosh's exact field labels
  assert.match(source,/نام فروشگاه \*/);
  assert.match(source,/رسته صنفی/);
  assert.match(source,/نام متصدی/);
  // units list: registrar column + inspector filter
  assert.match(source,/ثبت‌شده توسط/);
  assert.match(source,/id="shopInspector"/);
  assert.match(source,/state\.shopInspectorFilter/);
  // monitoring: labeled inspector markers, popup, name filter, per-inspector view
  assert.match(source,/function inspectorPopup/);
  assert.match(source,/function openInspectorMap/);
  assert.match(source,/function filterMonitoringInspector/);
  assert.match(source,/function inspectorMap/);
  assert.match(source,/function drawInspectorMap/);
  assert.match(source,/data-inspmap/);
  assert.match(source,/monitoringInspectorFilter/);
  assert.match(source,/id="clearInsp"/);
  assert.match(source,/مشاهده نقشه این بازرس/);
});

test('round-3 item 7: audit log records meaningful actions, scoped; logins are never logged', async()=>{
  const orgA='اتحادیه حسابرسی A', orgB='اتحادیه حسابرسی B';
  assert.equal((await register({username:'al.chpres',role:'MANAGER',organizationName:'اتاق اصناف',position:'CHAMBER_PRESIDENT'})).r.status,201);
  assert.equal((await register({username:'al.apres',role:'MANAGER',organizationName:orgA})).r.status,201);
  assert.equal((await register({username:'al.ainsp',organizationName:orgA})).r.status,201);
  assert.equal((await register({username:'al.binsp',organizationName:orgB})).r.status,201);
  const aCookie=await login('al.ainsp');
  const bCookie=await login('al.binsp');
  const aStart=await authRequest(aCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(aStart.r.status,201);
  const bStart=await authRequest(bCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(bStart.r.status,201);
  const chCookie=await login('al.chpres');
  const chLog=await authRequest(chCookie,'/api/audit-log?limit=500');
  assert.equal(chLog.r.status,200);
  const aEntry=chLog.d.items.find(x=>x.action==='START_MISSION'&&x.username==='al.ainsp');
  assert.ok(aEntry,'chamber sees inspector A mission start');
  assert.ok(chLog.d.items.some(x=>x.action==='START_MISSION'&&x.username==='al.binsp'),'chamber sees inspector B mission start');
  assert.ok(chLog.d.items.some(x=>x.action==='CREATE_ACCOUNT'&&x.username==='al.ainsp'&&x.details.position==='UNION_INSPECTOR'),'account creation is logged with username+position');
  assert.equal(chLog.d.items.filter(x=>x.action==='LOGIN').length,0,'logins are never written to the audit log');
  const pCookie=await login('al.apres');
  const pLog=await authRequest(pCookie,'/api/audit-log?limit=500');
  assert.equal(pLog.r.status,200);
  assert.ok(pLog.d.items.some(x=>x.action==='START_MISSION'&&x.username==='al.ainsp'),'union president sees own org entries');
  assert.equal(pLog.d.items.filter(x=>x.username==='al.binsp').length,0,'union president sees no other-org entries');
  assert.equal(pLog.d.items.filter(x=>x.username==='al.chpres').length,0,'union president sees no chamber entries');
  const iLog=await authRequest(aCookie,'/api/audit-log?limit=500');
  assert.equal(iLog.r.status,200);
  assert.ok(iLog.d.items.length>=1);
  assert.ok(iLog.d.items.every(x=>x.username==='al.ainsp'),'inspector sees only own entries');
  const unauth=await request('/api/audit-log');
  assert.equal(unauth.r.status,401);
  const ban=await authRequest(chCookie,'/api/employees/'+(await (await authRequest(chCookie,'/api/employees')).d.items.find(x=>x.username==='al.binsp')).id+'/ban',{method:'POST'});
  assert.equal(ban.r.status,200);
  const chLog2=await authRequest(chCookie,'/api/audit-log?limit=500');
  assert.ok(chLog2.d.items.some(x=>x.action==='ADMIN_BAN'&&x.username==='al.chpres'),'ban is logged under the acting president');
});

test('round-3 item 6: reports.xlsx is a real .xlsx (valid zip, 4 sheets, real values); managers only', async()=>{
  const { inflateRawSync } = await import('node:zlib');
  function readZip(buf){
    const entries={}; let off=0;
    while(off+30<=buf.length && buf.readUInt32LE(off)===0x04034b50){
      const method=buf.readUInt16LE(off+8);
      const cLen=buf.readUInt32LE(off+18);
      const nLen=buf.readUInt16LE(off+26);
      const eLen=buf.readUInt16LE(off+28);
      const name=buf.toString('utf8',off+30,off+30+nLen);
      const ds=off+30+nLen+eLen;
      const comp=buf.subarray(ds,ds+cLen);
      entries[name]=method===8?inflateRawSync(comp):comp;
      off=ds+cLen;
    }
    return entries;
  }
  const org='اتحادیه اکسل X';
  assert.equal((await register({username:'xl.pres',role:'MANAGER',organizationName:org})).r.status,201);
  assert.equal((await register({username:'xl.insp',organizationName:org})).r.status,201);
  const iCookie=await login('xl.insp');
  const start=await authRequest(iCookie,'/api/missions',{method:'POST',body:JSON.stringify(point(0))}); assert.equal(start.r.status,201);
  const shop=await authRequest(iCookie,'/api/shops',{method:'POST',body:JSON.stringify({name:'واحد اکسل',ownerName:'صاحب',mobile:'09120000000',nationalId:'',businessLicense:'HAS_LICENSE',category:'',address:'',latitude:35.474,longitude:51.685,description:''})});
  assert.equal(shop.r.status,201);
  const pCookie=await login('xl.pres');
  const r=await fetch(base+'/api/reports.xlsx',{headers:{Cookie:pCookie}});
  assert.equal(r.status,200);
  assert.match(r.headers.get('content-type')||'',/spreadsheetml/);
  const buf=Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0,2).toString('latin1'),'PK');
  const z=readZip(buf);
  assert.ok(z['xl/workbook.xml'],'workbook.xml present');
  assert.ok(z['xl/worksheets/sheet1.xml']&&z['xl/worksheets/sheet2.xml']&&z['xl/worksheets/sheet3.xml']&&z['xl/worksheets/sheet4.xml'],'all 4 sheets present');
  const wb=z['xl/workbook.xml'].toString('utf8');
  assert.ok(wb.includes('Missions')&&wb.includes('Shops')&&wb.includes('Inspections')&&wb.includes('Warnings'));
  const s1=z['xl/worksheets/sheet1.xml'].toString('utf8');
  assert.ok(s1.includes('M-101'),'missions sheet carries the mission code');
  assert.ok(s1.includes('بازرس'),'missions sheet carries the inspector name');
  const s2=z['xl/worksheets/sheet2.xml'].toString('utf8');
  assert.ok(s2.includes('واحد اکسل'),'shops sheet carries the unit name');
  const asInsp=await fetch(base+'/api/reports.xlsx',{headers:{Cookie:iCookie}});
  assert.equal(asInsp.status,404,'non-managers fall through to NOT_FOUND, same as /api/reports');
  const unauth=await fetch(base+'/api/reports.xlsx');
  assert.equal(unauth.status,401);
});

test('round-3 item 11: public /health answers 200 with a live DB', async()=>{
  const {r,d}=await request('/health');
  assert.equal(r.status,200); assert.equal(d.ok,true); assert.equal(d.database,'sqlite');
});

test('round-4: tile chain is Esri Street first, OpenTopoMap + Esri Imagery fallback, no CARTO/OSM', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(source,/TILE_SOURCES/);
  assert.match(source,/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Street_Map\/MapServer\/tile/);
  assert.match(source,/tile\.opentopomap\.org/);
  assert.match(source,/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile/);
  assert.doesNotMatch(source,/basemaps\.cartocdn\.com/);
  assert.doesNotMatch(source,/tile\.openstreetmap\.org/);
  assert.ok(source.indexOf('World_Street_Map')<source.indexOf('opentopomap'),'Esri Street is the primary layer');
  assert.match(source,/function drawTiles/);
  assert.match(source,/tile-note/);
  assert.match(source,/نقشه پایه بارگذاری نشد/);
  assert.equal((source.match(/(?<!function )drawTiles\(canvas/g)||[]).length,4,'all four maps use the shared tile helper');
  const css=await readFile(new URL('../web/styles.css',import.meta.url),'utf8');
  assert.match(css,/\.tile-note/);
  assert.match(css,/\.tile-attr/);
});

test('round-4: in-page nav grid, no fixed bottom bar, gesture maps, no zoom buttons', async()=>{
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  const css=await readFile(new URL('../web/styles.css',import.meta.url),'utf8');
  assert.doesNotMatch(source,/sidebar/);
  assert.doesNotMatch(css,/sidebar/);
  assert.match(source,/nav-grid/);
  assert.match(css,/\.nav-grid/);
  assert.doesNotMatch(source,/#zin|#zout|supZin|supZout|inspZin|inspZout/);
  assert.match(source,/function bindMapGestures/);
  assert.equal((source.match(/bindMapGestures\(/g)||[]).length,5,'helper defined once + bound on all four maps');
  assert.match(source,/tile-attr/);
});

test('round-4 hardening: tile source blacklist is time-limited with retry, not permanent', async()=>{
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/const tileBad=new Set\(\)/,'no permanent global blacklist');
  const block=source.match(/const TILE_COOLDOWN_MS=[\s\S]*?function markTileSourceBad\(idx,now\)\{[^}]*\}/);
  assert.ok(block,'time-limited cooldown helpers present in web/app.js');
  const sandbox={Map};
  runInNewContext(block[0]+'\nthis.__tile={tileSourceCoolingDown,markTileSourceBad,TILE_COOLDOWN_MS};',sandbox);
  const {tileSourceCoolingDown,markTileSourceBad,TILE_COOLDOWN_MS}=sandbox.__tile;
  assert.ok(Number.isFinite(TILE_COOLDOWN_MS)&&TILE_COOLDOWN_MS>0&&TILE_COOLDOWN_MS<=60000,'cooldown is a bounded positive interval');
  assert.equal(tileSourceCoolingDown(0,1000),false,'source usable before any failure');
  markTileSourceBad(0,1000);
  assert.equal(tileSourceCoolingDown(0,1000),true,'failed source is skipped immediately');
  assert.equal(tileSourceCoolingDown(0,1000+TILE_COOLDOWN_MS-1),true,'still cooling down just before expiry');
  assert.equal(tileSourceCoolingDown(0,1000+TILE_COOLDOWN_MS),false,'source returns to rotation after the cooldown expires');
  assert.equal(tileSourceCoolingDown(1,1000),false,'a failure on one source does not block the others');
  markTileSourceBad(0,5000);
  assert.equal(tileSourceCoolingDown(0,5000+TILE_COOLDOWN_MS),false,'a repeat failure re-arms the cooldown from the latest failure');
});

test('genericList: inspections + warnings pages exist, render lists, and create via the form (no ReferenceError)', async()=>{
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const source=await readFile(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(source,/function genericList\(c,title,kind\)/,'genericList is defined');
  assert.match(source,/p==='inspections'\)genericList\(c,'بازرسی‌ها','inspections'\)/,'renderPage routes inspections to genericList');
  assert.match(source,/p==='warnings'\)genericList\(c,'اخطارها','warnings'\)/,'renderPage routes warnings to genericList');
  assert.match(source,/await api\(kind\)/,'genericList fetches the list through the shared api() helper');
  assert.match(source,/faResult\(x\.result\)/,'inspection rows show the result via faResult');
  assert.match(source,/x\.warning_number/,'warning rows show the warning number');
  assert.match(source,/'FORBIDDEN':'دسترسی به این فهرست/,'403 is translated by faError');
  const lines=source.split('\n');
  const pick=p=>lines.find(l=>l.startsWith(p));
  const code=[pick('const esc='),pick('const faStatus='),pick('const faResult='),pick('const faError='),pick('async function genericList(')].join('\n');
  assert.ok(!code.includes('undefined'),'all extracted helpers found in source');
  const makeEl=()=>({innerHTML:'',textContent:'',value:'',classList:{add(){},remove(){}},onclick:null});
  const els={};
  const sandbox={
    document:{querySelector:s=>els[s]||(els[s]=makeEl())},
    state:{user:{role:'INSPECTOR'},shops:[{id:'s1',name:'فروشگاه تست'}],missions:[{id:'m1',code:'M-101',status:'ACTIVE'},{id:'m2',code:'M-100',status:'COMPLETED'}]},
    apiCalls:[],toasts:[],listItems:[],warnItems:[],failGetWith:null,
  };
  sandbox.$=s=>sandbox.document.querySelector(s);
  sandbox.api=async(path,opts={})=>{
    sandbox.apiCalls.push({path,opts});
    if(opts.method==='POST'&&path==='inspections')return {id:'insp-new'};
    if(opts.method==='POST'&&path==='warnings')return {id:'warn-new',warningNumber:'WR-2026-TEST01'};
    if(sandbox.failGetWith)throw new Error(sandbox.failGetWith);
    if(path==='inspections')return {items:sandbox.listItems};
    if(path==='warnings')return {items:sandbox.warnItems};
    throw new Error('NOT_FOUND');
  };
  sandbox.toast=t=>sandbox.toasts.push(t);
  runInNewContext(code+'\nthis.__test={genericList};',sandbox);
  const {genericList}=sandbox.__test;
  const c1={innerHTML:''};
  await genericList(c1,'بازرسی‌ها','inspections');
  assert.match(c1.innerHTML,/بازرسی‌ها/,'inspections page heading renders');
  assert.match(c1.innerHTML,/ثبت بازرسی جدید/,'inspector sees the create form above the list');
  assert.match(c1.innerHTML,/M-101/,'mission select lists the inspector mission (active first)');
  assert.match(els['#glList'].innerHTML,/موردی نیست/,'empty inspections list shows the Persian empty state');
  sandbox.listItems=[{shop_name:'فروشگاه تست',inspector_first_name:'علی',inspector_last_name:'رضایی',roleLabel:'بازرس اتحادیه',inspector_organization_name:'اتحادیه پوشاک',result:'NO_ISSUE',timestamp:'2026-12-10T10:00:00.000Z'}];
  const c2={innerHTML:''};
  await genericList(c2,'بازرسی‌ها','inspections');
  assert.match(els['#glList'].innerHTML,/فروشگاه تست/,'inspection row shows the shop name');
  assert.match(els['#glList'].innerHTML,/بدون مشکل/,'inspection row shows the result via faResult');
  assert.match(els['#glList'].innerHTML,/اتحادیه پوشاک/,'inspection row shows the organization');
  sandbox.$('#glShop').value='s1';sandbox.$('#glMission').value='m1';sandbox.$('#glResult').value='WARNING';sandbox.$('#glNotes').value='یادداشت تست';
  sandbox.listItems=[...sandbox.listItems,{shop_name:'فروشگاه تست',inspector_first_name:'علی',inspector_last_name:'رضایی',roleLabel:'بازرس اتحادیه',inspector_organization_name:'اتحادیه پوشاک',result:'WARNING',timestamp:'2026-12-10T11:00:00.000Z'}];
  await els['#glSave'].onclick();
  const post=sandbox.apiCalls.find(a=>a.opts.method==='POST'&&a.path==='inspections');
  assert.ok(post,'create form POSTs to /api/inspections');
  assert.deepEqual(JSON.parse(post.opts.body),{shopId:'s1',missionId:'m1',result:'WARNING',notes:'یادداشت تست'},'inspection POST body matches the API contract');
  assert.ok(sandbox.toasts.includes('بازرسی ثبت شد'),'success toast shown');
  assert.match(els['#glList'].innerHTML,/اخطار/,'list re-fetches and re-renders after create');
  const c3={innerHTML:''};
  sandbox.warnItems=[{warning_number:'WR-2026-AB12CD',shop_name:'فروشگاه تست',inspector_first_name:'علی',inspector_last_name:'رضایی',roleLabel:'بازرس اتحادیه',inspector_organization_name:'اتحادیه پوشاک',reason:'عدم رعایت',status:'OPEN',date:'2026-12-10T10:00:00.000Z'}];
  await genericList(c3,'اخطارها','warnings');
  assert.match(c3.innerHTML,/ثبت اخطار جدید/,'inspector sees the warning create form');
  assert.match(els['#glList'].innerHTML,/WR-2026-AB12CD/,'warning row shows the warning number');
  assert.match(els['#glList'].innerHTML,/عدم رعایت/,'warning row shows the reason');
  assert.match(els['#glList'].innerHTML,/باز/,'warning row shows OPEN as «باز»');
  sandbox.$('#glShop').value='s1';sandbox.$('#glMission').value='m1';sandbox.$('#glReason').value='علت تست';sandbox.$('#glDesc').value='توضیح تست';
  await els['#glSave'].onclick();
  const wpost=sandbox.apiCalls.find(a=>a.opts.method==='POST'&&a.path==='warnings');
  assert.ok(wpost,'create form POSTs to /api/warnings');
  assert.deepEqual(JSON.parse(wpost.opts.body),{shopId:'s1',missionId:'m1',reason:'علت تست',description:'توضیح تست'},'warning POST body matches the API contract');
  assert.ok(sandbox.toasts.some(t=>t.includes('WR-2026-TEST01')),'warning toast shows the returned warning number');
  sandbox.failGetWith='FORBIDDEN';
  const c4={innerHTML:''};
  await genericList(c4,'بازرسی‌ها','inspections');
  assert.match(c4.innerHTML,/بازرسی‌ها/,'heading still renders when the list fetch fails');
  assert.equal(els['#glErr'].textContent,'دسترسی به این فهرست برای نقش شما ممکن نیست','403 is shown as Persian error text, not a blank page or a throw');
  assert.match(els['#glList'].innerHTML,/دریافت فهرست ناموفق بود/,'failed fetch shows a fallback in the list area');
  sandbox.failGetWith=null;
  sandbox.state.user.role='MANAGER';
  const c5={innerHTML:''};
  await genericList(c5,'بازرسی‌ها','inspections');
  assert.doesNotMatch(c5.innerHTML,/ثبت بازرسی جدید/,'managers see the list but no create form');
});
