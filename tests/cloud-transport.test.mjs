import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import crypto from 'node:crypto'
import {createRequire} from 'node:module'

// Run against unpacked Desktop sources, without executing Electron's main,
// connecting to a backend or accessing any real OAuth material.
const src = process.env.SD_DESKTOP_SOURCE
test('Desktop registry → native bearer multipart; no cookie upload or POST replay',{skip:!src},async()=>{
  const root = path.resolve(src,'electron')
  const {outputFiles} = await build({stdin:{contents:`export {createBackendJsonFetcher} from './backend-json-fetch'
    export {pathForRegistryBackendRequest} from './connection-config'`,resolveDir:root},platform:'node',format:'cjs',bundle:true,write:false})
  const mod = {exports:{}}
  new Function('module','require',outputFiles[0].text)(mod,createRequire(import.meta.url))
  const {createBackendJsonFetcher,pathForRegistryBackendRequest} = mod.exports
  const source = await readFile(path.join(root,'main.ts'),'utf8')
  const body = source.match(/function multipartBody\(upload\) \{[\s\S]*?\n\}/)?.[0]
  assert.ok(body)
  const encode = new Function('crypto',`return (${body})`)(crypto)
  const upload = {filename:'dictation.webm',contentType:'audio/webm',bytes:Uint8Array.of(0,255,17).buffer}
  for (const profile of ['default','named']) {
    const suffix = pathForRegistryBackendRequest(`/api/plugins/smart-dictation/cloud-transcribe?owner_profile=${profile}`,profile,{sharedRemote:true},'POST')
    const descriptor = {baseUrl:'https://agent.invalid',authMode:'oauth'}
    const request = {method:'POST',upload}
    let attempts=0,cookies=0,refuse=false,available=true
    const fetcher = createBackendJsonFetcher({ensureNativeAccessToken:async()=>available?'fixture':null,
      fetchJsonViaOauthSession:async()=>{cookies++},fetchJson:async(url,token,opts)=>{
        attempts++
        assert.equal(token,null);assert.equal(opts.bearer,'fixture');assert.equal(opts.method,'POST')
        for (const key of ['profile','owner_profile']) assert.deepEqual(new URL(url).searchParams.getAll(key),[profile])
        const {contentType,body}=encode(opts.upload)
        assert.match(contentType,/^multipart\/form-data; boundary=/)
        assert.match(body.toString('latin1'),/name="file"; filename="dictation.webm"\r\nContent-Type: audio\/webm/)
        assert.ok(body.includes(Buffer.from(upload.bytes)))
        if(refuse)throw new Error('rejected')
        return true
      }})
    assert.ok(await fetcher(descriptor,suffix,request));refuse=true
    await assert.rejects(fetcher(descriptor,suffix,request),/rejected/);available=false
    await assert.rejects(fetcher(descriptor,suffix,request),/uploads are not supported/)
    assert.equal(attempts,2);assert.equal(cookies,0)
  }
})
