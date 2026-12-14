// Real desktop core + a separate single-writer website, entirely on loopback.
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {randomUUID} from 'node:crypto'
import {createServer,connect} from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const [core,site,stock]=process.argv.slice(2).map(f=>path.resolve(f))
const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cva-private-site-'))
const config=path.join(dir,'rule-site.json')
const ip='127.0.0.1'
async function port(){
 const s=createServer();s.listen(0,ip);await once(s,'listening')
 const n=s.address().port;s.close();await once(s,'close');return n
}
async function until(f,ms=8000){
 const limit=Date.now()+ms
 while(Date.now()<limit){try{const r=await f();if(r)return r}catch{}await sleep(250)}
 throw Error('local fixture timeout')
}
const origin=ip+':'+await port(),base='http://'+origin
const dashboard=String(await port()),loop=String(await port())
const opts={cwd:dir,windowsHide:true,stdio:'ignore'}
let daemon,server,info,reader,direct,selected
const targetPort=await port(),selectedPort=await port(),mixed=await port(),controller=await port()
const secret=randomUUID()
const providerURL='http://'+ip+':'+controller+'/providers/rules'
async function counts(){
 const r=await fetch(providerURL,{headers:{Authorization:'Bearer '+secret},signal:AbortSignal.timeout(1500)})
 const {providers}=await r.json()
 return [providers['cva-subbridge-direct'].ruleCount,providers['cva-subbridge-proxy'].ruleCount].join('/')
}
async function displayName(){
 const r=await fetch('http://'+ip+':'+controller+'/providers/proxies/cva-sync-status',{headers:{Authorization:'Bearer '+secret},signal:AbortSignal.timeout(1500)})
 if(!r.ok)return ''
 const {proxies}=await r.json()
 assert.equal(proxies.length,1)
 assert.equal(proxies[0].type.toLowerCase(),'reject')
 return proxies[0].name
}
async function route(host){
 const c=connect(mixed,ip)
 try{
  c.setTimeout(3000,()=>c.destroy(new Error('fixture socket timeout')))
  await once(c,'connect')
  c.write('CONNECT '+host+':'+targetPort+' HTTP/1.1\r\nHost: '+host+':'+targetPort+'\r\n\r\nCLIENT-FIXTURE')
  let reply=''
  for await (const chunk of c){
   reply+=chunk.toString()
   if(reply.includes('fixture-DIRECT'))return 'DIRECT'
   if(reply.includes('fixture-SELECTED'))return 'PROXY'
  }
  throw Error('missing route witness')
 }finally{c.destroy()}
}
async function consumer(template,item){
 const folder=path.join(dir,'stock')
 await fs.mkdir(folder)
 const cfg=path.join(folder,'config.yaml')
 const raw={'mixed-port':mixed,'external-controller':ip+':'+controller,secret,mode:'rule','allow-lan':false,'geo-auto-update':false,tun:{enable:false},hosts:{[item.host]:ip},proxies:[{name:'SELECTED',type:'http',server:ip,port:selectedPort}]}
 const yaml=Object.entries(raw).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')
 await fs.writeFile(cfg,yaml+'\n'+template.replaceAll('手选代理组','SELECTED'))
 direct=createServer(c=>c.end('fixture-DIRECT'))
 selected=createServer(c=>c.once('data',()=>c.end('HTTP/1.1 200 OK\r\n\r\nfixture-SELECTED')))
 direct.listen(targetPort,ip);selected.listen(selectedPort,ip)
 await Promise.all([once(direct,'listening'),once(selected,'listening')])
 reader=spawn(stock,['-d',folder,'-f',cfg],{...opts,stdio:['ignore','pipe','pipe']})
 for(const stream of [reader.stdout,reader.stderr])stream.on('data',b=>{
  if(process.env.CVA_FIXTURE_DEBUG==='1')console.log(b.toString().replaceAll(info.readToken,'[redacted]').replaceAll(secret,'[redacted]').slice(0,500))
 })
 await until(async()=>await counts()==='1/4').catch(async err=>{console.log('provider counts',await counts().catch(()=>null));throw err})
 await until(async()=> (await displayName()).includes(' · v1'))
 assert.equal(await route(item.host),'DIRECT')
 console.log('PASS stock Mihomo consumed original YAML, TCP target delivered direct')
}
function startSite(){server=spawn(site,['-config',config],opts)}
async function stop(proc){
 if(proc&&proc.exitCode===null&&proc.signalCode===null){
  const ended=once(proc,'exit');proc.kill();await ended
 }
}
try{
 execFileSync(site,['-config',config,'-init',base,'-listen',origin],opts)
 assert.throws(()=>execFileSync(site,['-config',config,'-init',base,'-listen',origin],opts))
 info=JSON.parse(await fs.readFile(config,'utf8'))
 const http=async (url,opts={})=>fetch(url,{redirect:'manual',signal:AbortSignal.timeout(2000),...opts})
 startSite()
 await until(async()=>(await http(base+'/v1/rules')).status===401)
 const cfg=path.join(dir,'config.yaml')
 await fs.writeFile(cfg,JSON.stringify({mode:'rule','geo-auto-update':false,'allow-lan':false,tun:{enable:false},proxies:[{name:'local-only',type:'http',server:ip,port:await port()}],
  'proxy-groups':[{type:'fallback',name:'VERGE-ADAPTIVE',proxies:['DIRECT','local-only'],'destination-aware':true,'destination-network':'private-local-scope','destination-network-auto':true,interval:0,lazy:true,url:base+'/local'}],
  rules:['MATCH,VERGE-ADAPTIVE']}))
 daemon=spawn(core,['-d',dir,'-f',cfg],{...opts,env:{...process.env,CVA_RULE_DIR:dir,CVA_RULE_PORT:dashboard,CVA_SITE_PORT:loop}})
 const url=await until(async()=> (await fs.readFile(path.join(dir,'admin.url'),'utf8')).match(/URL=(.+)/)[1].trim())
 const local='http://'+ip+':'+dashboard
 assert.equal(new URL(url).origin,local)
 const login=await http(url)
 assert.equal(login.status,303)
 const cookie=login.headers.get('set-cookie').split(';')[0]
 const api=async(action,resource='/api/state',code=200)=>{
  const r=await http(local+(action?'/api/action':resource),{headers:{Cookie:cookie,'X-Bridge':'1','Content-Type':'application/json'},...action&&{method:'POST',body:JSON.stringify(action)}})
  assert.equal(r.status,code)
  return r.json()
 }
 const scope=await until(async()=>(await api()).scope)
 await api({action:'bind',scope})
 await api({action:'settings',site:base,enabled:true,uploadMinutes:1,pullMinutes:17,writeToken:info.writeToken,readToken:info.readToken})
 const item={action:'rule',scope,host:'scope-fixture.example',port:targetPort,path:'DIRECT'}
 await api(item)
 const first=await api({action:'publish',scope})
 assert.match(first.syncUserId,/^[0-9A-F]{12}$/)
 assert(Number.isFinite(Date.parse(first.syncedAt)))
 const links=await api(null,'/api/links')
 assert(links.direct.startsWith(base+'/s/'))
 const body=async url=>(await http(url)).text()
 const label=async()=>decodeURIComponent(Buffer.from(await body(links.syncShadow),'base64').toString().split('#')[1])
 assert((await label()).includes('UID '+first.syncUserId+' · 同步成功 '))
 assert((await body(links.sync)).includes(await label()))
 const previous=await body(links.direct)
 await sleep(40)
 const confirmed=await api({action:'publish',scope})
 assert.equal(confirmed.version,first.version)
 assert(Date.parse(confirmed.syncedAt)>Date.parse(first.syncedAt))
 assert.equal(confirmed.syncUserId,first.syncUserId)
 assert.equal(await body(links.direct),previous)
 assert(previous.includes(item.host))
 assert((await (await http(links.example,{headers:{Cookie:cookie}})).text()).includes('interval: 1020'))
 let example
 if(stock){
  await api({action:'settings',site:base,enabled:true,uploadMinutes:1,pullMinutes:1})
  example=await (await http(links.example,{headers:{Cookie:cookie}})).text()
  assert(example.includes('interval: 60'))
 }
 await stop(server)
 await api({...item,path:'PROXY'})
 const failed=await api({action:'publish',scope},null,400)
 assert(failed.error)
 const start=Date.now()
 startSite()
 await until(async()=>(await http(base+'/v1/rules')).status===401)
 assert.equal(await body(links.direct),previous)
 assert.equal((await api()).version,1)
 assert.equal((await api()).syncedAt,confirmed.syncedAt)
 assert((await api()).error)
 console.log('PASS failed upload retained version 1 after website restart. Waiting for automatic retry...')
 if(stock){await sleep(5000);await consumer(example,item)}
 await until(async()=>(await api()).version===2,78000)
 const duration=Date.now()-start
 assert(duration>=58000)
 assert(!(await body(links.direct)).includes(item.host))
 assert((await body(links.proxy)).includes(item.host))
 assert((await body(links.shadow)).includes('(DOMAIN,'+item.host+'),(DST-PORT,'+targetPort+')),PROXY'))
 assert.equal((await api()).error,'')
 assert((await api(null,'/api/links')).direct===links.direct)
 if(stock){
  await until(async()=>await counts()==='0/5',16000)
  await until(async()=> (await displayName()).includes(' · v2'),16000)
  assert.equal(await displayName(),await label())
  assert.equal(await route(item.host),'PROXY')
  console.log('PASS stock Mihomo scheduled HTTP reload, TCP target delivered to selected proxy')
 }
 const second=await api()
 assert.equal(second.syncUserId,first.syncUserId)
 const unchangedStart=Date.now()
 await until(async()=>Date.parse((await api()).syncedAt)>Date.parse(second.syncedAt),78000)
 assert.equal((await api()).version,2)
 const confirmedAfterMs=Date.now()-unchangedStart
 assert(confirmedAfterMs>40000)
 console.log('PASS scheduled sync without rule changes confirmed version 2',confirmedAfterMs,'ms')
 await api({action:'revoke'})
 assert((await label()).endsWith(' · v3 · 仅保护规则'))
 assert(!(await body(links.shadow)).includes(item.host))
 if(stock){
  for(const name of ['proxy','direct']){
   const r=await http(providerURL+'/cva-subbridge-'+name,{method:'PUT',headers:{Authorization:'Bearer '+secret}})
   assert.equal(r.status,204)
  }
  assert.equal(await counts(),'0/4')
  assert.equal(await route(item.host),'PROXY')
 }
 console.log(JSON.stringify({timedRetryMs:duration,independentWebsite:true,autoNetwork:true,templateSeconds:1020,finalVersion:(await api()).version,revoke:true}))
}finally{
 await stop(daemon);await stop(server);await stop(reader);direct?.close();selected?.close()
 if(path.dirname(dir)===os.tmpdir()&&path.basename(dir).startsWith('cva-private-site-'))await fs.rm(dir,{recursive:true,force:true})
}
