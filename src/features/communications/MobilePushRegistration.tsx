import { useEffect } from 'react'
import { requireSupabase } from '../../services/supabase/client'
import { useAuth } from '../auth'

type NativePushBridge={
  requestPushPermission?:()=>void
  getMobilePushToken?:()=>string|null
  getMobilePushDeviceKey?:()=>string|null
  getAppVersion?:()=>string|null
}
type PushTokenEvent=CustomEvent<{token?:string}|string>

export function MobilePushRegistration(){
  const {status,session,hasRole}=useAuth()

  // The database RPC independently verifies active-owner authorization. This
  // client-side role gate avoids calling it for every signed-in account.
  useEffect(()=>{
    if(status!=='authenticated'||!session||!hasRole('owner'))return
    let active=true
    const client=requireSupabase()
    void (async()=>{
      try{
        const {error}=await client.rpc('enable_mobile_push_dispatch')
        if(active&&error)console.warn('Statistics Lover mobile push worker could not be enabled:',error.message)
      }catch(error){
        if(active)console.warn('Statistics Lover mobile push worker could not be enabled:',error)
      }
    })()
    return()=>{active=false}
  },[status,session?.user.id,hasRole])

  useEffect(()=>{
    if(status!=='authenticated'||!session||typeof window==='undefined')return
    const bridge=(window as Window & {StatisticsLoverNative?:NativePushBridge}).StatisticsLoverNative
    if(!bridge?.getMobilePushDeviceKey||!bridge.getMobilePushToken)return

    const client=requireSupabase()
    let active=true
    let registering=false

    const register=async(tokenOverride?:string)=>{
      const token=tokenOverride||bridge.getMobilePushToken?.()
      const deviceKey=bridge.getMobilePushDeviceKey?.()
      if(!active||registering||!token||!deviceKey)return
      registering=true
      try{
        const {error}=await client.rpc('register_mobile_push_device',{
          target_device_key:deviceKey,
          target_fcm_token:token,
          target_app_version:bridge.getAppVersion?.()??null,
        })
        if(error)console.warn('Statistics Lover push-device registration failed:',error.message)
      }catch(error){
        console.warn('Statistics Lover push-device registration failed:',error)
      }finally{
        registering=false
      }
    }

    const onPushToken=(event:Event)=>{
      const detail=(event as PushTokenEvent).detail
      const token=typeof detail==='string'?detail:detail?.token
      if(token)void register(token)
    }
    const refresh=()=>{if(document.visibilityState==='visible')void register()}

    window.addEventListener('statisticslover:push-token',onPushToken)
    window.addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)

    // Android handles the OS permission prompt and asynchronously returns the FCM token.
    bridge.requestPushPermission?.()
    void register()

    return()=>{
      active=false
      window.removeEventListener('statisticslover:push-token',onPushToken)
      window.removeEventListener('focus',refresh)
      document.removeEventListener('visibilitychange',refresh)
    }
  },[status,session?.user.id])

  return null
}
