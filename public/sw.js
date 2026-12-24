const CACHE_NAME='statistics-lover-static-v14'
const SHELL=['/','/manifest.webmanifest','/brand/statistics-lover-logo-clean.jpg?v=20261004-5']
const IMPORT_DB='statistics-lover-local-imports'
const IMPORT_STORE='files'
const MAX_IMPORT_BYTES=20*1024*1024

function importErrorRedirect(code){
  const target=new URL('/question-import',self.location.origin)
  target.searchParams.set('shareError',code)
  return Response.redirect(target.toString(),303)
}

function openImportDb(){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(IMPORT_DB,1)
    request.onupgradeneeded=()=>{
      if(!request.result.objectStoreNames.contains(IMPORT_STORE)){
        request.result.createObjectStore(IMPORT_STORE)
      }
    }
    request.onsuccess=()=>resolve(request.result)
    request.onerror=()=>reject(request.error||new Error('Could not open local import storage.'))
  })
}

async function saveSharedImport(key,file){
  const db=await openImportDb()
  try{
    await new Promise((resolve,reject)=>{
      const tx=db.transaction(IMPORT_STORE,'readwrite')
      tx.objectStore(IMPORT_STORE).put({
        blob:file,
        name:file.name,
        type:file.type||'',
        lastModified:file.lastModified||Date.now(),
      },key)
      tx.oncomplete=()=>resolve()
      tx.onerror=()=>reject(tx.error)
      tx.onabort=()=>reject(tx.error)
    })
  }finally{
    db.close()
  }
}

function isSupportedImport(file){
  const type=(file.type||'').toLowerCase()
  const extension=/\.(pdf|jpe?g|png|webp)$/i.test(file.name||'')
  return ['application/pdf','image/jpeg','image/png','image/webp'].includes(type)||extension
}

async function receiveSharedQuestionFile(request){
  try{
    const formData=await request.formData()
    const files=formData.getAll('sharedFiles').filter((value)=>value&&typeof value==='object'&&typeof value.name==='string'&&typeof value.size==='number')
    if(!files.length)return importErrorRedirect('no-file')
    if(files.length!==1)return importErrorRedirect('multiple-files')
    const file=files[0]
    if(file.size>MAX_IMPORT_BYTES)return importErrorRedirect('too-large')
    if(!isSupportedImport(file))return importErrorRedirect('unsupported')
    const id='shared:'+crypto.randomUUID()
    await saveSharedImport(id,file)
    const target=new URL('/question-import',self.location.origin)
    target.searchParams.set('sharedImportId',id)
    return Response.redirect(target.toString(),303)
  }catch{
    return importErrorRedirect('save-failed')
  }
}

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

self.addEventListener('fetch',(event)=>{
  const request=event.request
  const url=new URL(request.url)
  if(url.origin!==self.location.origin)return

  if(request.method==='POST'&&url.pathname==='/question-import/receive'){
    event.respondWith(receiveSharedQuestionFile(request))
    return
  }

  if(request.method!=='GET'||request.headers.has('authorization')||url.pathname==='/sw.js')return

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
