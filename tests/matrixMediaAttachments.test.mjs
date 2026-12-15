import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import crypto from 'node:crypto'
import test from 'node:test'
import { encryptAttachment, decryptAttachment } from 'matrix-encrypt-attachment'
import {
  decryptRoomAttachment,
  sendEncryptedFile,
  SessionExpiredError,
  validateEncryptedAttachmentFile,
} from '../src/matrixChat.ts'

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto
}

test('validateEncryptedAttachmentFile accepts supported files and rejects empty, >100MB, and unsupported types', () => {
  validateEncryptedAttachmentFile({ name: 'note.txt', size: 48, type: 'text/plain' })
  validateEncryptedAttachmentFile({ name: 'doc.pdf', size: 1024, type: 'application/pdf' })
  validateEncryptedAttachmentFile({ name: 'photo.png', size: 2048, type: 'image/png' })
  validateEncryptedAttachmentFile({ name: 'sample-unicode-文件 name.txt', size: 42, type: 'text/plain' })
  validateEncryptedAttachmentFile({ name: 'data.bin', size: 64, type: 'application/octet-stream' })
  validateEncryptedAttachmentFile({ name: 'clip.mp4', size: 4096, type: 'video/mp4' })
  validateEncryptedAttachmentFile({ name: 'audio.mp3', size: 4096, type: 'audio/mpeg' })

  assert.throws(() => validateEncryptedAttachmentFile({ name: 'empty.txt', size: 0, type: 'text/plain' }), /Empty files/)
  assert.throws(
    () => validateEncryptedAttachmentFile({ name: 'huge.bin', size: 100 * 1024 * 1024 + 1, type: 'application/octet-stream' }),
    /smaller than 100 MB/,
  )
  for (const bad of [
    { name: 'malware.exe', size: 14, type: 'application/x-msdownload' },
    { name: 'page.html', size: 50, type: 'text/html' },
    { name: 'vector.svg', size: 50, type: 'image/svg+xml' },
    { name: 'script.js', size: 50, type: 'application/javascript' },
  ]) {
    assert.throws(() => validateEncryptedAttachmentFile(bad), /Unsupported file type/)
  }
})

test('sendEncryptedFile rejects empty and unsupported files before encryption or upload', async () => {
  const prevWindow = globalThis.window
  globalThis.window = { isSecureContext: true, location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' } }
  try {
    let uploadCalled = false
    const fakeClient = { async uploadContent() { uploadCalled = true; return { content_uri: 'mxc://test/1' } } }
    const encRoom = { hasEncryptionStateEvent: () => true, roomId: '!enc:test' }

    await assert.rejects(
      () => sendEncryptedFile(fakeClient, encRoom, new File([], 'empty.txt', { type: 'text/plain' })),
      /Empty files/,
    )
    await assert.rejects(
      () => sendEncryptedFile(fakeClient, encRoom, new File([new Uint8Array([1, 2, 3])], 'bad.exe', { type: 'application/x-msdownload' })),
      /Unsupported file type/,
    )
    assert.equal(uploadCalled, false)
  } finally {
    globalThis.window = prevWindow
  }
})

test('decryptRoomAttachment rejects incomplete metadata, tampered ciphertext, wrong keys, truncation, and 404/500/401', async () => {
  const fakeClient = {
    getAccessToken: () => 'tok',
    mxcUrlToHttp: (mxc) => `https://chat.example.test/_matrix/client/v1/media/download/${mxc.slice(6)}`,
  }
  const session = { userId: '@alice:test', deviceId: 'DEV1', accessToken: 'tok', homeserver: 'https://chat.example.test' }

  await assert.rejects(() => decryptRoomAttachment(fakeClient, session, { url: 'mxc://test/1' }), /incomplete/i)
  await assert.rejects(
    () => decryptRoomAttachment(fakeClient, session, {
      url: 'mxc://test/1',
      v: 'v99',
      key: { k: 'abc', alg: 'A256CTR', ext: true, kty: 'oct', key_ops: ['encrypt', 'decrypt'] },
      iv: 'abc',
      hashes: { sha256: 'abc' },
    }),
    /Unsupported encrypted attachment format/,
  )
  await assert.rejects(
    () => decryptRoomAttachment(fakeClient, session, {
      url: 'mxc://test/1',
      v: 'v2',
      key: { k: 'abc', alg: 'A256CTR', ext: true, kty: 'oct', key_ops: ['encrypt', 'decrypt'] },
      iv: 'abc',
      hashes: { sha256: 'abc' },
      info: { size: -5 },
    }),
    /size metadata is invalid/,
  )

  const plaintext = Buffer.from('Top secret attachment content 🚀', 'utf8')
  const encrypted = await encryptAttachment(plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength))
  const ciphertext = new Uint8Array(encrypted.data)
  const validMeta = { ...encrypted.info, url: 'mxc://test/valid1', info: { size: ciphertext.byteLength, mimetype: 'text/plain' } }

  const realFetch = globalThis.fetch
  const realCreateObjectURL = URL.createObjectURL
  URL.createObjectURL = () => 'blob:ok'

  try {
    // 1. Tampered ciphertext -> SHA-256 mismatch
    const tampered = new Uint8Array(ciphertext)
    tampered[0] ^= 0xff
    globalThis.fetch = async () => new Response(tampered, { status: 200 })
    await assert.rejects(
      () => decryptRoomAttachment(fakeClient, session, { ...validMeta, url: 'mxc://test/tampered' }),
      /SHA-256 mismatch/,
    )

    // 2. Truncated download -> truncated error
    globalThis.fetch = async () => new Response(ciphertext.slice(0, 5), { status: 200 })
    await assert.rejects(
      () => decryptRoomAttachment(fakeClient, session, { ...validMeta, url: 'mxc://test/truncated' }),
      /truncated or incomplete/,
    )

    // 3. Malformed key rejects; wrong AES-CTR key never recovers original plaintext
    await assert.rejects(
      () => decryptRoomAttachment(fakeClient, session, { ...validMeta, key: { ...validMeta.key, k: 'invalid' }, url: 'mxc://test/badkey' }),
    )
    const wrongEncrypted = await encryptAttachment(Buffer.from('other').buffer)
    const wrongDecrypted = await decryptAttachment(ciphertext.buffer, { ...validMeta, key: wrongEncrypted.info.key })
    assert.notEqual(Buffer.from(wrongDecrypted).toString('utf8'), plaintext.toString('utf8'))

    // 4. 404 / 500 / 401
    globalThis.fetch = async () => new Response('Not Found', { status: 404 })
    await assert.rejects(() => decryptRoomAttachment(fakeClient, session, { ...validMeta, url: 'mxc://test/404' }), /no longer available/)

    globalThis.fetch = async () => new Response('Server Error', { status: 500 })
    await assert.rejects(() => decryptRoomAttachment(fakeClient, session, { ...validMeta, url: 'mxc://test/500' }), /HTTP 500/)

    globalThis.fetch = async () => new Response('Unauthorized', { status: 401 })
    await assert.rejects(
      () => decryptRoomAttachment(fakeClient, session, { ...validMeta, url: 'mxc://test/401' }),
      (err) => err instanceof SessionExpiredError,
    )
  } finally {
    globalThis.fetch = realFetch
    URL.createObjectURL = realCreateObjectURL
  }
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: staging Synapse encrypted media upload/download preserves SHA-256 and blocks unauthenticated download', async () => {
    const loginRes = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: 'qa_f02_user2' },
        password: 'QaRegPass2!2026',
      }),
    })
    assert.equal(loginRes.status, 200)
    const { access_token: token } = await loginRes.json()

    try {
      const plaintext = Buffer.from('SA Chat live staging encrypted attachment SHA-256 check 🚀\nLine 2', 'utf8')
      const expectedSha256 = crypto.createHash('sha256').update(plaintext).digest('hex')
      const encrypted = await encryptAttachment(plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength))

      // 1. Upload ciphertext (application/octet-stream, no filename)
      const uploadRes = await fetch(`${stagingUrl}/_matrix/media/v3/upload`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: `Bearer ${token}`,
        },
        body: encrypted.data,
      })
      assert.equal(uploadRes.status, 200)
      const { content_uri: mxcUri } = await uploadRes.json()
      assert.ok(mxcUri.startsWith('mxc://localhost/'))
      const mediaPath = mxcUri.slice('mxc://'.length)

      // 2. Unauthenticated download must be rejected (401)
      const unauthRes = await fetch(`${stagingUrl}/_matrix/client/v1/media/download/${mediaPath}`)
      assert.equal(unauthRes.status, 401)

      // 3. Authenticated download returns ciphertext (not plaintext) and decrypts to exact SHA-256
      const dlRes = await fetch(`${stagingUrl}/_matrix/client/v1/media/download/${mediaPath}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(dlRes.status, 200)
      const downloadedCipher = await dlRes.arrayBuffer()
      assert.equal(Buffer.from(downloadedCipher).includes(plaintext), false)

      const decryptedBuf = await decryptAttachment(downloadedCipher, encrypted.info)
      const decryptedBytes = Buffer.from(decryptedBuf)
      assert.equal(decryptedBytes.byteLength, plaintext.byteLength)
      assert.equal(crypto.createHash('sha256').update(decryptedBytes).digest('hex'), expectedSha256)
    } finally {
      await fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => undefined)
    }
  })
}
