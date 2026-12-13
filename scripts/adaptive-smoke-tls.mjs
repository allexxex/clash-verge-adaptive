import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { promisify } from 'node:util'

// Generate a fresh local trust anchor without installing certificates or
// retaining a private key on disk. Only Go's standard library is used.
export async function independentTLSFixture() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-smoke-certificate-'))
  let identity
  try {
    const source = path.join(temporary, 'certificate.go')
    await fs.writeFile(source, `package main
import (
  "crypto/ecdsa"
  "crypto/elliptic"
  "crypto/rand"
  "crypto/x509"
  "crypto/x509/pkix"
  "encoding/json"
  "encoding/pem"
  "math/big"
  "os"
  "time"
)
func main() {
  key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader); if err != nil { panic(err) }
  serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120)); if err != nil { panic(err) }
  certificate := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "Ephemeral local smoke fixture"},
    DNSNames: []string{"www.gstatic.com"}, NotBefore: time.Now().Add(-5*time.Minute), NotAfter: time.Now().Add(2*time.Hour),
    IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign|x509.KeyUsageDigitalSignature,
    ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
  der, err := x509.CreateCertificate(rand.Reader, certificate, certificate, &key.PublicKey, key); if err != nil { panic(err) }
  private, err := x509.MarshalPKCS8PrivateKey(key); if err != nil { panic(err) }
  if err = json.NewEncoder(os.Stdout).Encode(map[string]string{
    "cert": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
    "key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private})),
  }); err != nil { panic(err) }
}
`)
    const goos = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform]
    const goarch = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' }[process.arch]
    assert(goos && goarch, 'Unsupported native certificate generator platform')
    const { stdout } = await promisify(execFile)(process.env.CVA_GO || 'go', ['run', source], {
      cwd: temporary, windowsHide: true, timeout: 120000, maxBuffer: 65536,
      env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0', GOFLAGS: '',
        GO111MODULE: 'off', GOWORK: 'off', GOPROXY: 'off', GOSUMDB: 'off',
        GOMAXPROCS: '2', GOMEMLIMIT: '256MiB' },
    })
    identity = JSON.parse(stdout)
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()))
    assert(path.basename(temporary).startsWith('cva-smoke-certificate-'))
    await fs.rm(temporary, { recursive: true, force: true })
  }
  const connections = new Set()
  const stats = { connections: 0, handshakes: 0, applicationBytes: 0, handshakeErrors: 0 }
  const server = tls.createServer({ ...identity, minVersion: 'TLSv1.2' })
  server.on('tlsClientError', () => { stats.handshakeErrors++ })
  server.on('secureConnection', socket => {
    stats.handshakes++
    assert.equal(socket.servername, 'www.gstatic.com')
    socket.on('data', bytes => { stats.applicationBytes += bytes.length })
    socket.on('error', () => {})
    socket.on('end', () => socket.end())
  })
  return {
    certificate: identity.cert,
    stats,
    accept(socket, head) {
      assert.equal(head.length, 0, 'TLS probe sent bytes before CONNECT acknowledgement')
      stats.connections++
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
      socket.on('error', () => {})
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      server.emit('connection', socket)
    },
    verify() {
      assert(stats.handshakes > 0, 'No trusted independent TLS handshake completed')
      assert.equal(stats.applicationBytes, 0, 'Independent TLS probe sent application data')
    },
    close() { for (const socket of connections) socket.destroy() },
  }
}
