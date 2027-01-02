const CACHE_NAME='statistics-lover-static-v19'
const SHELL=['/','/manifest.webmanifest','/brand/statistics-lover-logo-clean.jpg?v=20261004-5']
self.addEventListener('install',(event)=>{
  event.waitUntil(caches.open(CACHE_NAME).then((cache)=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))
})

self.addEventListener('activate',(event)=>{
  event.waitUntil(
    caches.keys()
      .then((keys)=>Promise.all(keys.filter((key)=>key!==CACHE_NAME).map((key)=>caches.delete(key))))
      .then(()=>self.clients.claim())
  )
})

const DRIVE_PLAYBACK_PATH='/__sl-drive-playback/'
const DRIVE_SESSION_DB='statistics-lover-drive-session'
const DRIVE_SESSION_STORE='session'
const DRIVE_SESSION_KEY='current'

function openDriveSessionDb(){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DRIVE_SESSION_DB,1)
    request.onupgradeneeded=()=>{
      if(!request.result.objectStoreNames.contains(DRIVE_SESSION_STORE)){
        request.result.createObjectStore(DRIVE_SESSION_STORE)
      }
    }
    request.onsuccess=()=>resolve(request.result)
    request.onerror=()=>reject(request.error||new Error('Protected playback storage is unavailable.'))
  })
}

async function writeDriveSession(value){
  const db=await openDriveSessionDb()
  await new Promise((resolve,reject)=>{
    const transaction=db.transaction(DRIVE_SESSION_STORE,'readwrite')
    transaction.objectStore(DRIVE_SESSION_STORE).put(value,DRIVE_SESSION_KEY)
    transaction.oncomplete=resolve
    transaction.onerror=()=>reject(transaction.error||new Error('Could not save playback session.'))
    transaction.onabort=()=>reject(transaction.error||new Error('Playback session save was aborted.'))
  })
  db.close()
}

async function readDriveSession(){
  const db=await openDriveSessionDb()
  const value=await new Promise((resolve,reject)=>{
    const request=db.transaction(DRIVE_SESSION_STORE,'readonly').objectStore(DRIVE_SESSION_STORE).get(DRIVE_SESSION_KEY)
    request.onsuccess=()=>resolve(request.result||null)
    request.onerror=()=>reject(request.error||new Error('Could not read playback session.'))
  })
  db.close()
  return value
}

async function clearDriveSession(){
  const db=await openDriveSessionDb()
  await new Promise((resolve,reject)=>{
    const transaction=db.transaction(DRIVE_SESSION_STORE,'readwrite')
    transaction.objectStore(DRIVE_SESSION_STORE).delete(DRIVE_SESSION_KEY)
    transaction.oncomplete=resolve
    transaction.onerror=()=>reject(transaction.error||new Error('Could not clear playback session.'))
  })
  db.close()
}

self.addEventListener('message',(event)=>{
  const message=event.data||{}
  const reply=event.ports&&event.ports[0]
  event.waitUntil((async()=>{
    try{
      if(message.type==='PING_DRIVE_SESSION_WORKER'){
        reply&&reply.postMessage({ok:true,version:2})
        return
      }else if(message.type==='SET_DRIVE_SESSION'){
        if(!message.accessToken||!message.publishableKey||!message.supabaseUrl){
          throw new Error('The signed-in playback session is incomplete.')
        }
        await writeDriveSession({
          accessToken:message.accessToken,
          publishableKey:message.publishableKey,
          supabaseUrl:String(message.supabaseUrl).replace(/\/$/,''),
          expiresAt:Number(message.expiresAt||0),
        })
      }else if(message.type==='CLEAR_DRIVE_SESSION'){
        await clearDriveSession()
      }else{
        throw new Error('Unknown secure playback message.')
      }
      reply&&reply.postMessage({ok:true})
    }catch(error){
      reply&&reply.postMessage({
        ok:false,
        error:error instanceof Error?error.message:'Protected playback session update failed.',
      })
    }
  })())
})

self.addEventListener('fetch',(event)=>{
  const request=event.request
  const url=new URL(request.url)
  if(url.origin!==self.location.origin)return

  if(request.method!=='GET'&&request.method!=='HEAD')return
  if(url.pathname==='/sw.js')return

  const driveMatch=url.pathname.match(/^\/__sl-drive-playback\/(lecture|resource)\/([0-9a-f-]{36})$/i)
  if(driveMatch){
    event.respondWith((async()=>{
      try{
        const session=await readDriveSession()
        if(!session||!session.accessToken||!session.publishableKey||!session.supabaseUrl){
          return new Response(JSON.stringify({error:'Sign in again to watch this recording.'}),{
            status:401,headers:{'content-type':'application/json','cache-control':'private, no-store'},
          })
        }
        if(session.expiresAt&&session.expiresAt<=Math.floor(Date.now()/1000)+15){
          return new Response(JSON.stringify({error:'Your session expired. Refresh the learning page to continue playback.'}),{
            status:401,headers:{'content-type':'application/json','cache-control':'private, no-store'},
          })
        }
        const headers=new Headers({
          authorization:'Bearer '+session.accessToken,
          apikey:session.publishableKey,
          accept:request.headers.get('accept')||'*/*',
        })
        if(driveMatch[1]==='resource'){
          headers.set('x-statistics-lover-resource-viewer','1')
        }
        for(const name of ['range','if-range']){
          const value=request.headers.get(name)
          if(value)headers.set(name,value)
        }
        const target=new URL(session.supabaseUrl+'/functions/v1/lecture-recording-playback')
        target.searchParams.set(driveMatch[1]==='lecture'?'driveLectureId':'driveResourceId',driveMatch[2])
        if(driveMatch[1]==='resource'&&url.searchParams.get('download')==='1'){
          target.searchParams.set('download','1')
        }
        return await fetch(target.toString(),{
          method:request.method,
          headers,
          cache:'no-store',
          redirect:'follow',
        })
      }catch{
        return new Response(JSON.stringify({error:'The protected recording stream could not be reached.'}),{
          status:502,headers:{'content-type':'application/json','cache-control':'private, no-store'},
        })
      }
    })())
    return
  }

  if(request.headers.has('authorization'))return

  if(request.mode==='navigate'){
    event.respondWith(
      fetch(request).catch(async()=>{
        const cached=await caches.match('/')
        return cached||Response.error()
      })
    )
    return
  }

  if(['script','style','font','image'].includes(request.destination)){
    event.respondWith(
      caches.match(request).then((cached)=>{
        const network=fetch(request).then((response)=>{
          if(response.ok){
            const copy=response.clone()
            void caches.open(CACHE_NAME).then((cache)=>cache.put(request,copy))
          }
          return response
        }).catch(()=>cached)
        return cached||network
      })
    )
  }
})
