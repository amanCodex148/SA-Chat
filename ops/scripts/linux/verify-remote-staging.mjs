import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as sdk from 'matrix-js-sdk'
import { encryptAttachment, decryptAttachment } from 'matrix-encrypt-attachment'
import { MatrixKeyBackupService } from '../../../src/matrixKeyBackup.ts'
import { attachSecretStorageKeyStore, MatrixSecretStorageKeyStore } from '../../../src/matrixSecretStorage.ts'
import { MatrixSecuritySetup } from '../../../src/matrixSecuritySetup.ts'

// Remote staging acceptance suite using disposable accounts only.
// Usage:
//   STAGING_BASE_URL=https://<STAGING_DOMAIN> STAGING_ALICE=<userA> STAGING_BOB=<userB> STAGING_PASS=<pass> \
//   node --experimental-strip-types ops/scripts/linux/verify-remote-staging.mjs

const BASE_URL = process.env.STAGING_BASE_URL
const ALICE_USER = process.env.STAGING_ALICE
const BOB_USER = process.env.STAGING_BOB
const PASSWORD = process.env.STAGING_PASS
const PASSPHRASE = process.env.STAGING_RECOVERY_PASSPHRASE || `StagingPassphrase!${Date.now()}`

assert(BASE_URL && BASE_URL.startsWith('https://'), 'Set STAGING_BASE_URL=https://<STAGING_DOMAIN>')
assert(ALICE_USER && BOB_USER && PASSWORD, 'Set STAGING_ALICE, STAGING_BOB, and STAGING_PASS for disposable test users')

async function loginAndStart(username, deviceName) {
  const tempClient = sdk.createClient({ baseUrl: BASE_URL })
  const loginRes = await tempClient.loginRequest({
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: username },
    password: PASSWORD,
    initial_device_display_name: deviceName,
  })
  const keyStore = new MatrixSecretStorageKeyStore()
  const client = sdk.createClient({
    baseUrl: BASE_URL,
    accessToken: loginRes.access_token,
    userId: loginRes.user_id,
    deviceId: loginRes.device_id,
    cryptoCallbacks: keyStore.callbacks,
  })
  attachSecretStorageKeyStore(client, keyStore)
  await client.initRustCrypto({ useIndexedDB: false })
  await client.startClient({ initialSyncLimit: 20 })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Sync timeout for ${username}/${deviceName}`)), 30000)
    const onSync = (state) => {
      if (state === 'PREPARED' || state === 'SYNCING') {
        clearTimeout(timer)
        client.removeListener(sdk.ClientEvent.Sync, onSync)
        resolve()
      }
    }
    client.on(sdk.ClientEvent.Sync, onSync)
  })
  return { client, keyStore, deviceId: loginRes.device_id, userId: loginRes.user_id }
}

async function waitFor(fn, timeoutMs = 30000, label = 'condition') {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await fn()
    if (val) return val
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function downloadAndDecryptAttachment(client, fileInfo) {
  const [serverName, mediaId] = fileInfo.url.slice('mxc://'.length).split('/')
  const downloadUrl = `${BASE_URL}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`
  const res = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${client.getAccessToken()}` } })
  assert.equal(res.status, 200)
  return Buffer.from(await decryptAttachment(await res.arrayBuffer(), fileInfo))
}

async function main() {
  // 1. HTTPS edge & API auth gate
  const edgeRes = await fetch(`${BASE_URL}/`)
  assert.equal(edgeRes.status, 200)
  assert(edgeRes.headers.get('strict-transport-security'), 'Missing HSTS header')
  const authGate = await fetch(`${BASE_URL}/api/v1/auth/sessions`)
  assert.equal(authGate.status, 401)

  const aliceA = await loginAndStart(ALICE_USER, 'Staging Device A')
  const bob = await loginAndStart(BOB_USER, 'Staging Bob')
  try {
    // 2. Cross-signing + Secret Storage + key backup + dual passphrase
    const setupA = new MatrixSecuritySetup(aliceA.client, aliceA.userId, aliceA.keyStore, () => true)
    let recoveryKey = null
    const setupRes = await setupA.setup({
      requestPassword: async () => PASSWORD,
      showNewRecoveryKey: async (key) => { recoveryKey = key; return true },
      requestRecoveryKey: async () => recoveryKey,
    })
    assert(recoveryKey && setupRes.crossSigningReady && setupRes.secretStorageReady)

    const backupA = new MatrixKeyBackupService(aliceA.client, aliceA.userId, { keyStore: aliceA.keyStore })
    const snapSetup = await backupA.setupAndUploadHistoricalBackup()
    assert.equal(snapSetup.snapshot.state, 'enabled_verified')
    await backupA.addRecoveryPassphraseToAccount(recoveryKey, PASSPHRASE)

    // 3. Encrypted room + message + encrypted attachment
    const { room_id: roomId } = await aliceA.client.createRoom({
      visibility: sdk.Visibility.Private,
      preset: sdk.Preset.TrustedPrivateChat,
      invite: [bob.userId],
      initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    })
    await bob.client.joinRoom(roomId)
    await waitFor(() => aliceA.client.getRoom(roomId)?.getJoinedMemberCount() === 2, 15000, 'Bob join')

    const textBody = `Remote staging E2EE text ${Date.now()}`
    const textSend = await aliceA.client.sendTextMessage(roomId, textBody)

    const plain = Buffer.from(`STAGING-ATTACHMENT-${Date.now()}`, 'utf8')
    const expectedSha = createHash('sha256').update(plain).digest('hex')
    const enc = await encryptAttachment(plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength))
    const up = await aliceA.client.uploadContent(new Blob([enc.data], { type: 'application/octet-stream' }), {
      type: 'application/octet-stream',
      includeFilename: false,
    })
    const fileSend = await aliceA.client.sendMessage(roomId, {
      msgtype: 'm.file',
      body: 'staging-check.txt',
      info: { mimetype: 'text/plain', size: plain.byteLength },
      file: { ...enc.info, url: up.content_uri },
    })

    await waitFor(async () => {
      const s = await backupA.refreshStatus({ forceServerCheck: true })
      return s.state === 'enabled_verified' && (s.serverSessionCount ?? 0) >= 1 && (s.remainingToUpload ?? 0) === 0 ? s : null
    }, 30000, 'backup upload')

    // 4. Device B recovery-key restore
    const aliceB = await loginAndStart(ALICE_USER, 'Staging Device B')
    try {
      const roomB = await waitFor(() => aliceB.client.getRoom(roomId), 15000, 'Device B room')
      await waitFor(() => roomB.getLiveTimeline().getEvents().some((e) => e.getId() === fileSend.event_id), 15000, 'Device B event')
      const backupB = new MatrixKeyBackupService(aliceB.client, aliceB.userId, { keyStore: aliceB.keyStore })
      const resB = await backupB.restoreWithRecoveryKey(recoveryKey)
      assert((resB.importedKeys ?? 0) >= 1)
      const fileEvtB = roomB.getLiveTimeline().getEvents().find((e) => e.getId() === fileSend.event_id)
      await aliceB.client.decryptEventIfNeeded(fileEvtB)
      const gotB = await downloadAndDecryptAttachment(aliceB.client, fileEvtB.getContent().file)
      assert.equal(createHash('sha256').update(gotB).digest('hex'), expectedSha)
      const textEvtB = roomB.getLiveTimeline().getEvents().find((e) => e.getId() === textSend.event_id)
      await aliceB.client.decryptEventIfNeeded(textEvtB)
      assert.equal(textEvtB.getContent().body, textBody)
    } finally {
      aliceB.client.stopClient()
    }

    // 5. Device C passphrase restore + wrong passphrase rejection
    const aliceC = await loginAndStart(ALICE_USER, 'Staging Device C')
    try {
      const roomC = await waitFor(() => aliceC.client.getRoom(roomId), 15000, 'Device C room')
      await waitFor(() => roomC.getLiveTimeline().getEvents().some((e) => e.getId() === fileSend.event_id), 15000, 'Device C event')
      const backupC = new MatrixKeyBackupService(aliceC.client, aliceC.userId, { keyStore: aliceC.keyStore })
      await assert.rejects(() => backupC.restoreWithPassphrase('WrongPassphrase-999!'), /does not match/i)
      const resC = await backupC.restoreWithPassphrase(PASSPHRASE)
      assert((resC.importedKeys ?? 0) >= 1)
      const fileEvtC = roomC.getLiveTimeline().getEvents().find((e) => e.getId() === fileSend.event_id)
      await aliceC.client.decryptEventIfNeeded(fileEvtC)
      const gotC = await downloadAndDecryptAttachment(aliceC.client, fileEvtC.getContent().file)
      assert.equal(createHash('sha256').update(gotC).digest('hex'), expectedSha)
    } finally {
      aliceC.client.stopClient()
    }

    console.log('REMOTE_STAGING_ACCEPTANCE_PASSED=true')
  } finally {
    aliceA.client.stopClient()
    bob.client.stopClient()
  }
  process.exit(0)
}

main().catch((err) => {
  console.error('REMOTE_STAGING_ACCEPTANCE_FAILED', err)
  process.exit(1)
})
