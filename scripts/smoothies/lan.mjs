import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { lanLocalHostname, lanOrigin, startLanFront } from '../customer/lan.mjs';

const inside = (parent, child) => { const relative = path.relative(parent, child); return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`); };
const local = value => typeof value === 'string' && path.isAbsolute(value) && !/^(?:\\\\|\/\/)/.test(value);
export async function readSmoothiesLan(env, { sourceRoot = path.resolve(import.meta.dirname, '../..'), interfaces = networkInterfaces() } = {}) {
  const values = [env.SMOOTHIES_LAN_ORIGIN, env.SMOOTHIES_LAN_CERT_FILE, env.SMOOTHIES_LAN_KEY_FILE];
  if (values.every(value => !value)) return null;
  assert.ok(values.every(Boolean), 'La configuración HTTPS de Smoothies está incompleta. Repite la configuración de red.');
  const bind = lanOrigin(values[0]);
  assert.ok(bind.port !== 3180 && bind.port !== 58000 && bind.port !== 55432, 'Usa un puerto HTTPS distinto de los servicios internos.');
  assert.ok(Object.values(interfaces).flat().some(entry => entry && !entry.internal && entry.address === bind.address), 'La dirección privada configurada no pertenece a esta PC. Revisa su reserva de red.');
  const [certFile, keyFile] = values.slice(1);
  const actualRoot = await realpath(sourceRoot);
  for (const file of [certFile, keyFile]) {
    assert.ok(local(file) && !inside(sourceRoot, file), 'Conserva certificado y clave HTTPS en una carpeta privada fuera del código.');
    const info = await lstat(file);
    assert.ok(info.isFile() && !info.isSymbolicLink(), 'Usa los archivos HTTPS privados provisionados.');
    assert.ok(!inside(actualRoot, await realpath(file)), 'Conserva certificado y clave HTTPS fuera del código y de los paquetes.');
  }
  const cert = new X509Certificate(await readFile(certFile));
  assert.equal(cert.checkIP(bind.address), bind.address, 'El certificado HTTPS no corresponde a la IP de esta PC.');
  assert.ok(Date.parse(cert.validFrom) <= Date.now() && Date.parse(cert.validTo) > Date.now(), 'El certificado HTTPS no está vigente. Requiere renovación y aceptación.');
  assert.ok(cert.checkPrivateKey(createPrivateKey(await readFile(keyFile))), 'La clave HTTPS no corresponde al certificado.');
  const identity = cert.publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
  return { ...bind, certFile, keyFile, fingerprint: cert.fingerprint256, identity,
    localHostname: env.SMOOTHIES_LAN_HOSTNAME || undefined };
}

/**
 * @typedef {Pick<import('@homebridge/ciao').CiaoService, 'advertise' | 'getHostname'> & {
 *   once(event: 'hostname-change', listener: () => void): unknown
 * }} NamePublication
 * @param {{ address: string, localHostname: string }} config
 * @param {(options: import('@homebridge/ciao').ResponderOptions) => {
 *   createService(options: import('@homebridge/ciao').ServiceOptions): NamePublication,
 *   shutdown(): Promise<void>
 * }} [getResponder]
 */
export async function prepareSmoothiesPublisher({ address, localHostname }, getResponder) {
  const hostname = lanLocalHostname(localHostname);
  assert.equal(lanOrigin(`https://${address}:3443`).address, address, 'El anuncio usa la IP privada del POS.');
  getResponder ??= (await import('@homebridge/ciao')).getResponder;
  const responder = getResponder({ interface: address, disableIpv6: true });
  let stopping;
  const close = () => stopping ??= Promise.resolve().then(() => responder.shutdown()).catch(error => {
    console.error(`No se pudo retirar el anuncio local: ${error.message}`);
  });
  try {
    const label = hostname.slice(0, -'.local'.length);
    const service = responder.createService({
      name: label, type: 'https', hostname: label, port: 443, restrictedAddresses: [address], disabledIpv6: true,
    });
    service.once('hostname-change', () => {
      console.error(`El nombre ${hostname} ya está en uso. La dirección IP sigue disponible.`);
      void close();
    });
    return {
      async start() {
        await service.advertise();
        assert.ok(service.getHostname() === `${hostname}.` && !stopping, 'El nombre local está ocupado');
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openSmoothiesLan(config) {
  if (!config) return null;
  const options = { origin: config.origin, appPort: 3180, certFile: config.certFile, keyFile: config.keyFile };
  const primary = await startLanFront(options);
  if (!config.localHostname) return primary;
  try {
    const alias = await startLanFront({ ...options, localHostname: config.localHostname });
    let publisher, closing = false;
    return {
      ...primary,
      async publishAlias() {
        publisher ??= prepareSmoothiesPublisher(config);
        const selected = await publisher;
        if (closing) return;
        await selected.start();
        console.log(`Acceso HTTPS por nombre local: ${alias.origin}`);
      },
      async close() {
        closing = true;
        await Promise.all([
          primary.close(),
          alias.close(),
          publisher?.then(selected => selected.close(), () => {}),
        ]);
      },
    };
  } catch (error) {
    console.error(`No se pudo abrir el acceso por nombre local. La caja sigue disponible en ${primary.origin}.`, error.message);
    return primary;
  }
}
