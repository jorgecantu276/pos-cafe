// Exact-installed-package browser acceptance. The outer acceptance harness owns this synthetic instance.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { get } from 'node:http';
import { get as httpsGet } from 'node:https';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { freshLocalApi } from '../testing/local-api.mjs';
import { lanOrigin } from '../customer/lan.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const localBase = 'http://127.0.0.1:3180';
const base = process.env.POS_TEST_LAN_ORIGIN ? lanOrigin(process.env.POS_TEST_LAN_ORIGIN).origin : localBase;
if (base !== localBase) assert.ok(process.env.NODE_EXTRA_CA_CERTS, 'Configura la autoridad PEM sintética para Node y acepta su confianza en el navegador de prueba. No se omiten errores TLS.');
const localApi = 'http://127.0.0.1:58000';
const viewport = { width:1366, height:768 };
const auth = { autoRefreshToken:false, persistSession:false };
const audit = true;
const portableHome = process.env.POS_TEST_PORTABLE_HOME;
assert.ok(portableHome && path.isAbsolute(portableHome));
const artifacts = process.env.POS_ACCEPTANCE_ARTIFACTS;
assert.ok(artifacts && path.isAbsolute(artifacts));
await mkdir(artifacts, {recursive:true});
const release = JSON.parse((await readFile(path.join(portableHome,'release.json'),'utf8')).replace(/^\uFEFF/,''));
const installedApp = path.join(portableHome,'versiones',release.id,'app');
const {decryptBusinessArchive,sha256} = await import(pathToFileURL(path.join(installedApp,'lib/business-backup-format.mjs')));
const {restoreSmoothiesArchive} = await import(pathToFileURL(path.join(installedApp,'scripts/smoothies/restore-local.mjs')));
const {prepareLocal} = await import(pathToFileURL(path.join(installedApp,'scripts/smoothies/prepare-local.mjs')));
let stack, browser, diagnosticPage;
const browserEvents = [];
const redactions = [];
function sanitize(value) {
  let text = String(value);
  for (const secret of redactions) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted token]')
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[redacted key]')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted database URL]');
}
function diagnosticUrl(value) {
  try { const url = new URL(value); return url.origin + url.pathname; }
  catch { return '[unavailable URL]'; }
}
function record(event) {
  browserEvents.push({ at: new Date().toISOString(), ...event });
  if (browserEvents.length > 60) browserEvents.shift();
}
function ok({data,error}) {if(error) throw Error(error.message); return data;}
async function raw(url,encoding) {
  return new Promise((resolve,reject)=>{
    const outgoing=(new URL(url).protocol === 'https:' ? httpsGet : get)(url,{headers:{'accept-encoding':encoding}},response=>{
      const parts=[];
      response.on('data',chunk=>parts.push(chunk));
      response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,bytes:Buffer.concat(parts)}));
      response.on('error',reject);
    });
    outgoing.on('error',reject);
  });
}
try {
  const settings = parseEnv(await readFile(path.join(portableHome,'instalacion.env'),'utf8'));
  const config = {api:localApi,database:settings.SMOOTHIES_DATABASE_URL,anon:settings.SMOOTHIES_ANON_KEY,
    service:settings.SMOOTHIES_SERVICE_KEY,password:process.env.SMOOTHIES_ADMIN_PASSWORD};
  redactions.push(config.anon, config.service, config.password, new URL(config.database).password);
  const db=new Client({connectionString:config.database});
  await db.connect();
  stack={db,cleanup:()=>db.end()};
  const publicConfig=await fetch(`${base}/smoothies-config.js`);
  assert.equal(publicConfig.status,200);
  const publicScript=await publicConfig.text();
  assert.ok(publicScript.includes(config.anon)&&!publicScript.includes(config.service));
  const login=await (await fetch(`${base}/login`)).text();
  const asset=login.match(/src="([^"]*\/_next\/static\/[^" ]+\.js[^" ]*)"/)[1].replaceAll('&amp;','&');
  const identity=await raw(new URL(asset,base),'identity');
  const compressed=await raw(new URL(asset,base),'gzip');
  assert.equal(identity.status,200); assert.equal(compressed.status,200);
  const decoded=compressed.headers['content-encoding']==='gzip'?gunzipSync(compressed.bytes):compressed.bytes;
  assert.deepEqual(decoded,identity.bytes);
  console.log('PASS: production JavaScript bytes match for gzip and identity requests.');
  const admin=createClient(config.api,config.anon,{auth});
  const service=createClient(config.api,config.service,{auth});
  ok(await admin.auth.signInWithPassword({email:'admin@smoothies.local',password:config.password}));
  for(let attempt=0;;attempt++) {
    const response=await admin.rpc('pos_smoothies_special');
    if(response.error?.code!=='PGRST202'||attempt===40){ok(response);break;}
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  const menu = [
    ['Mango con plátano', '16 oz', 85], ['Fresa con plátano', '16 oz', 80],
    ['Piña con coco', '16 oz', 85], ['Frutos rojos', '16 oz', 95],
    ['Cacao y plátano', '20 oz', 105], ['Verde con manzana', '20 oz', 95],
  ].map(([name, size, price]) => ({ id: randomUUID(), name, size, price, notes: '' }));
  const oat = { id: randomUUID(), name: 'Leche de avena', kind: 'milk', price: 5, scope: 'selected', productIds: [menu[0].id, menu[1].id, menu[4].id] };
  const soy = { id: randomUUID(), name: 'Leche de soya', kind: 'milk', price: 5, scope: 'selected', productIds: menu.slice(0, -1).map(product => product.id) };
  const chia = { id: randomUUID(), name: 'Chía', kind: 'add-on', price: 8, scope: 'all', productIds: [] };
  const stock = [{ id: randomUUID(), name: 'Vaso de 16 oz', unit: 'pzas', quantity: null, pack: '', cost: null },
    { id: randomUUID(), name: 'Mango congelado', unit: 'kg', quantity: 8, pack: '', cost: null }];
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const form = { version: 1, menu, extras: [oat, soy, chia], stock };
  const backupRoot=portableHome;
  const backups={directory:path.join(backupRoot,'respaldos'),keyFile:path.join(backupRoot,'clave','recuperacion.key')};
  assert.equal((await (await fetch(`${localBase}/api/local-instance`)).json()).protocol, 1);
  const recipeDemo = true;
  browser = await chromium.launch({ channel: 'msedge', headless: audit || process.argv.includes('--headless'), args: ['--window-size=1420,860'] });

  const page = await browser.newPage({ viewport });
  diagnosticPage = page;
  page.on('pageerror', error => record({ kind: 'page-error', message: sanitize(error.message).slice(0, 1500) }));
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning')
      record({ kind: 'console-' + message.type(), message: sanitize(message.text()).slice(0, 1500) });
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === base && url.pathname.startsWith('/api/backend/rest/v1/rpc/'))
      record({ kind: 'local-rpc', method: response.request().method(), url: diagnosticUrl(response.url()),
        status: response.status(), publicKeyMatches: response.request().headers().apikey === config.anon });
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (url.origin === base && url.pathname.startsWith('/api/backend/rest/v1/rpc/'))
      record({ kind: 'local-rpc-failed', method: request.method(), url: diagnosticUrl(request.url()),
        message: sanitize(request.failure()?.errorText || 'Request failed') });
  });
  await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => false }));
  // Browser traffic must remain on the visible origin even when the browser
  // happens to run on the PC. Allowing direct loopback calls would mask iPad bugs.
  const localOrigins = new Set([base]);
  await page.route('**/*', route => localOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  if (portableHome) {
    await page.route(`${base}/api/backend/auth/v1/**`, route => {
      assert.equal(route.request().headers().apikey, config.anon);
      return route.continue();
    });
  }
  if (audit) {
    await page.route(`${base}/api/backend/rest/v1/rpc/pos_login_profiles`, route =>
      route.fulfill({ status: 503, json: { message: 'Synthetic temporary profile outage' } }), { times: 1 });
  }
  await page.goto(`${base}/login`);
  assert.equal(await page.locator('link[rel~="icon"][href*="favicon"]').count(), 0);
  if (audit) {
    const retry = page.getByRole('button', { name: 'Reintentar cargar usuarios', exact: true });
    await retry.waitFor();
    const beforeRetry = await page.evaluate(() => performance.timeOrigin);
    await retry.click();
    await page.getByRole('button', { name: 'Administrador', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin), beforeRetry, 'Retry must keep the login document.');
  }
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  assert.equal(await page.getByLabel('Contraseña', { exact: true }).evaluate(input => input === document.activeElement), true);
  await page.screenshot({ path: path.join(artifacts, 'POS Smoothies - Acceso.png') });
  await page.getByLabel('Contraseña', { exact: true }).fill(config.password);
  await page.getByRole('button', { name: 'Acceder', exact: true }).click();
  await page.waitForURL(`${base}/`);
  if (audit) {
    const opening = page.getByRole('dialog', { name: 'Abrir caja' });
    await opening.waitFor();
    assert.equal(await opening.getByLabel('Dólares iniciales', { exact: true }).count(), 0);
    assert.equal(ok(await admin.rpc('pos_drawer_status')).rate, null);
    await opening.getByRole('link', { name: 'tipo de cambio' }).click();
    await page.getByRole('button', { name: 'Editar tipo de cambio' }).click();
    await page.getByLabel('Tipo de cambio guardado MXN por USD').fill('20');
    await page.getByRole('button', { name: 'Guardar', exact: true }).click();
    await page.getByText('1 USD = 20 MXN', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Volver a caja' }).click();
    await opening.getByRole('spinbutton', { name: 'Piezas de 100 pesos' }).fill('3');
    await opening.getByLabel('Dólares iniciales', { exact: true }).fill('1');
    await opening.getByText('$320.00', { exact: true }).waitFor();
    await opening.getByRole('button', { name: 'Abrir caja', exact: true }).click();
    await opening.waitFor({ state: 'hidden' });
    assert.equal(ok(await admin.rpc('pos_drawer_status')).rate, 20);
    const shiftId = ok(await admin.rpc('pos_drawer_status')).active.id;
    await page.goto(`${base}/admin/caja`);
    for (const value of ['18', '20']) {
      await page.getByRole('button', { name: 'Editar tipo de cambio' }).click();
      await page.getByLabel('Tipo de cambio guardado MXN por USD').fill(value);
      await page.getByRole('button', { name: 'Guardar', exact: true }).click();
      await page.getByText('Tipo de cambio guardado.', { exact: true }).waitFor();
      assert.equal(ok(await admin.rpc('pos_drawer_status')).rate, Number(value));
      assert.equal(ok(await admin.rpc('pos_drawer_status')).active.id, shiftId);
    }
    console.log('PASS: primera apertura con $300 MXN y $1 USD al tipo de cambio guardado.');
    await page.goto(`${base}/admin/productos`);
    await page.getByText('Importar formulario de smoothies', { exact: true }).click();
    const importFile = { name: 'menu-smoothies.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(form)) };
    const picker = page.getByLabel('Archivo descargado del formulario');
    for (const message of [/Formulario importado/, /Este archivo ya se importó/]) {
      await picker.setInputFiles(importFile);
      await page.getByRole('button', { name: 'Confirmar importación' }).click();
      await page.getByText(message).waitFor();
    }
    assert.equal(ok(await admin.from('products').select('id')).length, menu.length);
    assert.ok(ok(await admin.rpc('pos_smoothies_opening_plan')).every(row => row.counted === null));
    console.log('PASS: importación desde pantalla, reintento sin duplicar y conteo de apertura pendiente.');
    await page.getByText(/^Conteo de apertura/).click();
    for (const [name, quantity] of [['Vaso de 16 oz', '0'], ['Mango congelado', '2,375']]) {
      await page.getByRole('button', {name: `Contar ${name}`}).click();
      await page.getByLabel(/Cantidad contada/).fill(quantity);
      await page.getByRole('button', {name: 'Guardar conteo'}).click();
      await page.getByText(`Conteo de ${name} guardado.`).waitFor();
    }
    await page.getByText('Conteo de apertura · 2 de 2 insumos').waitFor();
    assert.deepEqual(ok(await admin.rpc('pos_smoothies_opening_plan')).map(row => [row.quantity,row.counted]), [[8,2.375],[null,0]]);
    const corrected = structuredClone(form);
    corrected.stock[1].quantity = 10;
    await picker.setInputFiles({ ...importFile, buffer: Buffer.from(JSON.stringify(corrected)) });
    await page.getByRole('button', { name: 'Confirmar importación' }).click();
    await page.getByText(/Formulario importado/).waitFor();
    await page.reload();
    await page.getByText('Conteo de apertura · 2 de 2 insumos').waitFor();
    assert.deepEqual(ok(await admin.rpc('pos_smoothies_opening_plan')).map(row => [row.quantity,row.counted]), [[10,2.375],[null,0]]);
    console.log('PASS: conteo de cero y decimal, corrección del formulario y reapertura de página.');
    await page.getByRole('button', { name: 'Editar Mango con plátano 16 oz' }).click();
    await page.getByLabel('Subir foto').setInputFiles({ name: 'mango.png', mimeType: 'image/png', buffer: photo });
    await page.getByRole('button', {name: 'Quitar foto'}).waitFor();
    await page.getByRole('button', {name: 'Guardar cambios'}).click();
    await page.getByText('Cambios guardados.', {exact: true}).waitFor();
  }
  if (recipeDemo) {
    const recipeName = 'Mango con coco';
    const privateNote = 'Probar con menos hielo para que quede más cremoso.';
    await page.goto(`${base}/admin/productos`);
    await page.goto(`${base}/admin/recetario`);
    await page.getByRole('button', { name: 'Nueva receta' }).click();
    await page.getByLabel('Nombre de la receta').fill(recipeName);
    await page.getByLabel('Ingredientes y cantidades').fill('150 g de mango\n120 ml de leche de coco\n40 g de hielo');
    await page.getByLabel('Pasos de preparación (opcional)').fill('Licuar primero el mango con la leche de coco. Agregar hielo al final.');
    await page.getByLabel('Resultado y próximo ajuste (opcional)').fill(privateNote);
    if (audit) {
      page.once('dialog', dialog => dialog.dismiss());
      await page.getByRole('link', { name: 'Volver a caja' }).click();
      assert.match(page.url(), /\/admin\/recetario/);
      assert.equal(await page.getByLabel('Resultado y próximo ajuste (opcional)').inputValue(), privateNote);
      console.log('PASS: navegar fuera del recetario avisa y permite conservar el borrador.');
    }
    await page.getByRole('button', { name: 'Guardar prueba' }).click();
    await page.getByText('Prueba 1', { exact: true }).waitFor();
    const [card] = ok(await admin.rpc('pos_smoothies_recipes'));
    assert.equal(card.product_id, null);
    assert.equal(ok(await admin.from('products').select('id').eq('name', recipeName)).length, 0);

    await page.getByRole('button', { name: 'Hacer otra prueba' }).click();
    assert.match(await page.getByLabel('Ingredientes y cantidades').inputValue(), /40 g de hielo/);
    await page.getByLabel('Ingredientes y cantidades').fill('150 g de mango\n120 ml de leche de coco\n25 g de hielo');
    await page.getByLabel('Resultado y próximo ajuste (opcional)').fill('Me gustó la textura. La próxima vez probaría una pizca de canela.');
    await page.getByRole('button', { name: 'Guardar prueba' }).click();
    await page.getByText('Prueba 2', { exact: true }).waitFor();


    await page.reload();
    await page.getByRole('button', { name: /Mango con coco.*2 pruebas/ }).click();
    await page.getByText('Prueba 1', { exact: true }).click();
    await page.getByText(privateNote, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Comparar pruebas' }).click();
    assert.match(await page.getByLabel('Primera versión').locator('option:checked').innerText(), /Prueba 1/);
    assert.match(await page.getByLabel('Segunda versión').locator('option:checked').innerText(), /Prueba 2/);
    assert.equal(await page.locator('.recipe-difference').count(), 4);
    await page.screenshot({ path: path.join(artifacts, 'POS Smoothies - Comparar pruebas.png') });

    const secondPassword = randomBytes(20).toString('hex');
    async function otherAccount(username, role) {
      const email = `${username}@smoothies.local`;
      const { user } = ok(await service.auth.admin.createUser({ email, password: secondPassword, email_confirm: true }));
      ok(await service.from('profiles').insert({ id: user.id, full_name: username, username, role, is_active: true }));
      const client = createClient(config.api, config.anon, { auth });
      ok(await client.auth.signInWithPassword({ email, password: secondPassword }));
      return client;
    }
    const otherAdmin = await otherAccount('otracuenta', 'admin');
    const staff = await otherAccount('cajaprueba', 'cashier');
    assert.deepEqual(ok(await otherAdmin.rpc('pos_smoothies_recipes')), []);
    assert.equal((await otherAdmin.rpc('pos_smoothies_recipe_trials', { p_recipe: card.id })).error?.code, '42501');
    assert.equal((await staff.rpc('pos_smoothies_recipes')).error?.code, '42501');
    assert.ok((await createClient(config.api, config.anon, { auth }).rpc('pos_smoothies_recipes')).error);

    assert.equal(await page.getByRole('button', { name: 'Llevar al menú', exact: true }).count(), 0);
    assert.equal(ok(await admin.from('products').select('id').eq('name', `${recipeName} 16 oz`)).length, 0);
    const { id: productId } = ok(await service.from('products').insert({
      name: `${recipeName} 16 oz`, price: 89.5, category: 'Smoothies', is_active: false,
    }).select('id').single());
    await page.goto(`${base}/admin/productos`);
    if (audit) {
      await page.getByRole('button', { name: 'Extras', exact: true }).click();
      await page.getByRole('button', { name: 'Nuevo extra', exact: true }).click();
      await page.getByLabel('Nombre', {exact:true}).fill('Coco tostado');
      await page.getByLabel('Precio (MXN)').fill('0');
      await page.getByRole('checkbox', {name: 'Mango con coco 16 oz (inactivo)'}).check();
      await page.getByRole('button', {name: 'Guardar nuevo'}).click();
      await page.getByText('Cambios guardados.', {exact: true}).waitFor();
      const savedScope = ok(await admin.from('extras').select('applicable_product_ids').eq('name', 'Coco tostado').single());
      assert.deepEqual(savedScope.applicable_product_ids,[productId]);
      await page.getByRole('button', { name: 'Productos', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Fuera de venta', exact: true }).click();
    await page.getByRole('button', { name: `Editar ${recipeName} 16 oz` }).waitFor();
    await page.getByRole('button', { name: `Poner en venta ${recipeName} 16 oz`, exact: true }).click();
    await page.getByText('Cambios guardados.', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Volver a caja' }).click();
    await page.getByRole('button', { name: /Mango con coco 16 oz,.*89\.50/ }).waitFor();
    const featured = ok(await admin.from('products').select('id').eq('name', 'Mango con plátano 16 oz').single());
    ok(await admin.rpc('pos_set_smoothies_special', { p_product: featured.id, p_revision: 0 }));
    await page.reload();
    await page.getByRole('button', { name: /^Especial de la semana: Mango/ }).click();
    const builder = page.getByRole('dialog', { name: 'Arma tu smoothie' });
    assert.equal(await builder.getByRole('button', { name: /Coco tostado/ }).count(), 0);
    await builder.getByRole('button', { name: /Leche de avena/ }).click();
    await builder.getByRole('button', { name: /Chía/ }).click();
    assert.equal(await builder.locator('[data-creamy=true][data-toppings=true]').count(), 1);
    assert.match(await builder.locator('footer').innerText(), /\$98\.00/);
    await page.screenshot({ path: path.join(artifacts, 'POS Smoothies - Arma tu bebida.png') });
    await builder.getByRole('button', { name: 'Cambiar smoothie' }).click();
    await builder.getByRole('button', { name: 'Verde con manzana 20 oz' }).click();
    assert.equal(await builder.locator('[data-tone=green]').count(), 1);
    assert.equal(await builder.getByRole('button', { name: /Leche de avena|Leche de soya/ }).count(), 0);
    await builder.getByRole('button', { name: 'Cerrar Arma tu smoothie' }).click();
    await page.getByRole('button', { name: /Mango con coco 16 oz,.*89\.50/ }).click();
    if (audit) {
      await builder.getByRole('button', { name: /Coco tostado/ }).click();
      console.log('PASS: extra creado en Catálogo para un producto inactivo; en caja aparece únicamente en el producto asignado tras reactivarlo.');
    }
    await page.getByRole('button', { name: 'Agregar a la orden' }).click();
    await page.getByRole('button', { name: `Aumentar cantidad de ${recipeName} 16 oz` }).click();
    await page.locator('.workspace-total').getByText('$179.00', { exact: true }).waitFor();
    await page.getByRole('button', { name: `Reducir cantidad de ${recipeName} 16 oz` }).click();
    assert.equal(await page.getByRole('button', { name: /Control de entrega/ }).count(), 0);
    await page.getByRole('button', { name: 'Cobrar', exact: true }).click();
    const payment = page.getByRole('dialog', { name: 'Cobrar', exact: true });
    const changePreview = payment.locator('footer .workspace-change');
    await page.getByRole('group', { name: 'Billetes recibidos' }).getByRole('button', { name: '$100', exact: true }).click();
    await changePreview.getByText('$10.50', { exact: true }).waitFor();
    assert.deepEqual(await payment.locator('.workspace-payment-methods button').allTextContents(), ['MXN', 'USD y MXN', 'Tarjeta']);
    await payment.getByRole('button', { name: 'USD y MXN', exact: true }).click();
    assert.equal(await payment.getByRole('button', { name: /^Recibir .* USD$/ }).count(), 0);
    await payment.locator('.workspace-checkout-usd').getByText('$5', { exact: true }).waitFor();
    await page.getByLabel('Recibido USD').fill('5');
    assert.equal(await page.getByLabel('Recibido MXN').inputValue(), '');
    await changePreview.getByText('$10.50', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Recibido USD').inputValue(), '5');
    await page.getByLabel('Recibido USD').fill('3');
    await payment.getByRole('button', { name: 'Importe exacto', exact: true }).click();
    assert.equal(await page.getByLabel('Recibido USD').inputValue(), '3');
    assert.equal(await page.getByLabel('Recibido MXN').inputValue(), '29.5');
    await changePreview.getByText('$0.00', { exact: true }).waitFor();
    await page.getByLabel('Recibido MXN').fill('40');
    await changePreview.getByText('$10.50', { exact: true }).waitFor();
    assert.equal(await changePreview.getByText('Cambio MXN', { exact: true }).isVisible(), true);
    const savedSale = page.waitForResponse(response => response.url().endsWith('/rpc/pos_checkout'));
    await page.getByRole('button', { name: 'Confirmar pago' }).click();
    const saleReply = await savedSale;
    assert.equal(saleReply.status(), 200, await saleReply.text());
    const sale = await saleReply.json();
    assert.equal(sale.pager_number, null);
    assert.equal(sale.payment_method, 'mixto');
    assert.equal(sale.tender_mxn, 40);
    assert.equal(sale.tender_usd, 3);
    assert.equal(sale.exchange_rate, 20);
    assert.equal(sale.change_mxn, 10.5);
    await page.getByText(`Pedido #${sale.ticket_number}`).waitFor();
    if (audit) {
      const deadline = Date.now() + 15_000;
      for (;;) {
        let count = 0;
        let journal;
        try {
          journal = new DatabaseSync(path.join(portableHome, portableHome ? 'impresion' : '.print-data', 'mock-jobs.sqlite'), {readOnly:true});
          count = journal.prepare("select count(*) as total from jobs where order_id=? and state='submitted'").get(sale.id).total;
        } catch {} finally { journal?.close(); }
        if (count === 2) break;
        assert.ok(Date.now() < deadline, 'Ambas copias deben quedar registradas en impresión simulada');
        await new Promise(resolve => setTimeout(resolve,250));
      }
    }
    await page.screenshot({ path: path.join(artifacts, 'POS Smoothies - Cobro por folio.png') });
    await page.getByRole('button', { name: 'Nueva venta' }).click();
    if (audit) {
      let nativePopups = 0;
      page.on('popup', () => { nativePopups++; });
      await page.getByRole('button', { name: 'Terminar turno' }).click();
      const closing = page.getByRole('dialog', { name: 'Cierre de caja' });
      await closing.getByLabel('Concepto del gasto').fill('Vasos de prueba');
      await closing.getByLabel('Importe del gasto').fill('9.50');
      await closing.getByRole('button', { name: 'Registrar gasto' }).click();
      await closing.getByText('Vasos de prueba', { exact: true }).waitFor();
      await closing.getByLabel('Piezas de 100 pesos al cierre').fill('3');
      await closing.getByLabel('Piezas de 20 pesos al cierre').fill('1');
      await closing.getByLabel('Dólares finales').fill('4');
      await closing.getByRole('checkbox', { name: /Terminé de contar/ }).check();
      assert.ok(await closing.getByText('Caja Cuadrada').isVisible());
      const closeResponse = page.waitForResponse(response => response.url().endsWith('/rpc/pos_close_shift'));
      const cutResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/shift-printing');
      page.on('dialog', dialog => dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss());
      await closing.getByRole('button', { name: 'Confirmar cierre' }).click();
      assert.equal((await closeResponse).status(), 200);
      await closing.waitFor({ state: 'hidden' });
      const cut = await cutResponse;
      assert.equal(cut.status(), 200, await cut.text());
      const cutRequest = cut.request().postDataJSON();
      const cutResult = await cut.json();
      assert.deepEqual(cutResult.jobs.map(job => [job.orderId, job.audience, job.state]),
        [[`shift:${cutRequest.shiftId}`, 'customer', 'submitted']]);
      await page.getByText('Corte registrado en la cola de prueba.', { exact: true }).waitFor();
      const repeatPrint = (pathname, payload) => page.evaluate(async ({ pathname, payload }) => {
        const response = await fetch(pathname, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-pos-print': '1' },
          body: JSON.stringify(payload),
        });
        return { status: response.status, body: await response.json() };
      }, { pathname, payload });
      const cutRepeat = await repeatPrint('/api/shift-printing', cutRequest);
      assert.equal(cutRepeat.status, 200);
      assert.equal(cutRepeat.body.jobs[0].orderId, cutResult.jobs[0].orderId);
      assert.equal(cutRepeat.body.jobs[0].attempts, 1);
      assert.equal(ok(await admin.rpc('pos_drawer_status')).active, null);
      await page.goto(`${base}/admin/cortes`);
      await page.getByText('No hay un turno abierto', { exact: true }).waitFor();
      assert.equal((await stack.db.query('select count(*)::int as n from public.shifts')).rows[0].n, 1);
      const cutCopyResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/shift-printing');
      await page.getByRole('button', { name: /^Reimprimir corte de / }).click();
      const cutCopyReply = await cutCopyResponse;
      assert.equal(cutCopyReply.status(), 200, await cutCopyReply.text());
      const cutCopyRequest = cutCopyReply.request().postDataJSON();
      const cutCopyId = `shift-copy:${cutRequest.shiftId}:${cutCopyRequest.copyId}`;
      assert.deepEqual((await cutCopyReply.json()).jobs.map(job => [job.orderId, job.audience, job.state]),
        [[cutCopyId, 'customer', 'submitted']]);
      await page.getByText('Copia del corte registrada en la cola de prueba.', { exact: true }).waitFor();
      const cutCopyRepeat = await repeatPrint('/api/shift-printing', cutCopyRequest);
      assert.equal(cutCopyRepeat.status, 200);
      assert.equal(cutCopyRepeat.body.jobs[0].orderId, cutCopyId);
      assert.equal(cutCopyRepeat.body.jobs[0].attempts, 1);
      console.log('PASS: venta mixta, cambio en pesos, gasto y cierre cuadrado con $320 MXN y $4 USD.');
      await page.goto(`${base}/admin/ventas`);
      const folio = String(sale.ticket_number).padStart(4, '0');
      await page.getByText(`#${folio}`, { exact: true }).click();
      const storedDetail = page.getByRole('dialog', { name: `Ticket #${folio}` });
      for (const line of ['Coco tostado', 'Incluido', 'Efectivo MXN + USD', '$40.00 MXN', '$3.00 USD', '1 USD = $20 MXN', '$10.50 MXN'])
        await storedDetail.getByText(line, { exact: true }).waitFor();
      const receiptResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/receipts'
        && response.request().method() === 'POST');
      await page.getByRole('button', { name: 'Reimprimir ticket', exact: true }).click();
      const response = await receiptResponse;
      assert.equal(response.status(), 200, await response.text());
      const receipt = await response.json();
      const receiptRequest = response.request().postDataJSON();
      const copyId = `receipt-copy:${sale.id}:${receiptRequest.copyId}`;
      assert.deepEqual(receipt.jobs.map(job => [job.orderId, job.audience, job.state]), [[copyId, 'customer', 'submitted']]);
      await page.getByText('Copia registrada en impresión de prueba.', { exact: true }).waitFor();
      const reprintRepeat = await repeatPrint('/api/receipts', receiptRequest);
      assert.equal(reprintRepeat.status, 200);
      assert.equal(reprintRepeat.body.jobs[0].orderId, copyId);
      assert.equal(reprintRepeat.body.jobs[0].attempts, 1);
      const journal = new DatabaseSync(path.join(portableHome, 'impresion', 'mock-jobs.sqlite'), { readOnly: true });
      try {
        assert.equal(journal.prepare('select count(*) as n from jobs where order_id=?').get(sale.id).n, 2);
        const job = journal.prepare("select document, attempts from jobs where order_id=? and audience='customer' and state='submitted'");
        const shift = job.get(cutResult.jobs[0].orderId);
        assert.equal(shift.attempts, 1);
        const slip = JSON.parse(shift.document).sections.flat().join('\n');
        assert.match(slip, /Corte de caja/i);
        assert.match(slip, /89\.50/);
        assert.match(slip, /Vasos de prueba/);
        const shiftCopy = job.get(cutCopyId);
        assert.equal(shiftCopy.attempts, 1);
        assert.match(JSON.parse(shiftCopy.document).sections.flat().join('\n'), /REIMPRESIÓN/i);
        const copy = job.get(copyId);
        assert.equal(copy.attempts, 1);
        const printed = JSON.parse(copy.document).sections.flat().join('\n');
        assert.match(printed, /REIMPRESIÓN/i);
        assert.match(printed, /Lumma Fresh/);
        assert.match(printed, /Recibido \$100\.00 MXN/);
        assert.match(printed, /Cambio\s+\$10\.50 MXN/);
        assert.doesNotMatch(printed, /USD|RFC|datos fiscales/);
      } finally { journal.close(); }
      assert.equal(nativePopups, 0);
      console.log('PASS: the saved cut and explicit nonfiscal MXN reprint use the PC journal, without browser print popups or double submission.');
      await page.goto(`${base}/admin/respaldos`);
      const createBackup = page.getByRole('button', { name: 'Crear respaldo' });
      const backupResponse = page.waitForResponse(response => response.url().endsWith('/api/backups') && response.request().headers()['x-pos-backup'] === '1');
      await createBackup.click();
      const backupReply = await backupResponse;
      assert.equal(backupReply.status(), 200, await backupReply.text());
      let status = await backupReply.json();
      assert.ok(status.lastSuccess?.filename);
      const external = process.env.POS_TEST_BACKUP_EXPORT_DIR;
      if (external) {
        assert.ok(path.isAbsolute(external));
        assert.equal(status.externalCopy?.state, 'copied');
        assert.equal(sha256(await readFile(path.join(external, status.lastSuccess.filename))), status.lastSuccess.sha256);
        console.log('PASS: installed backup operation exports the exact encrypted archive to its configured synthetic external destination.');
        const unavailable = external + '.unavailable-' + randomUUID();
        await rename(external, unavailable);
        try {
          const failedCopyResponse = page.waitForResponse(response => response.url().endsWith('/api/backups') && response.request().headers()['x-pos-backup'] === '1');
          await createBackup.click();
          const reply = await failedCopyResponse;
          assert.equal(reply.status(), 200);
          status = await reply.json();
          assert.ok(status.lastSuccess?.filename);
          assert.equal(status.externalCopy?.state, 'failed');
          assert.ok(!status.lastError, 'Unavailable external media must not turn the verified local archive into a failed backup.');
          await writeFile(path.join(artifacts, 'external-copy-fixture.json'), JSON.stringify({ filename: status.lastSuccess.filename,
            sha256: status.lastSuccess.sha256, bytes: status.lastSuccess.bytes, copiedInitially: true, unavailablePreservedLocal: true }));
          console.log('PASS: an unavailable external destination preserves a newly verified local archive for restoration.');
        } finally { await rename(unavailable, external); }
      }
      const storedBytes = await readFile(path.join(backups.directory, status.lastSuccess.filename));
      const attachment = await page.request.get(`${base}/api/backups?download=latest`, {headers:{'accept-encoding':'gzip'}});
      assert.equal(attachment.status(), 200);
      assert.equal(attachment.headers()['content-type'], 'application/octet-stream');
      assert.equal(attachment.headers()['content-disposition'], `attachment; filename="${status.lastSuccess.filename}"`);
      assert.equal(sha256(await attachment.body()), sha256(storedBytes));
      console.log('PASS: authenticated backup attachment preserves its exact encrypted bytes and filename.');
      const archive = decryptBusinessArchive(storedBytes, await readFile(backups.keyFile));
      const target = await freshLocalApi({ portBase: 55541, emptyWithStorage: true });
      try {
        await prepareLocal({ ...target.config, apiPort: 55541, dbPort: 55542, restoreOnly: true });
        const restoreUrl = new URL(target.config.database);
        restoreUrl.username = 'supabase_admin';
        const restoreDb = new Client({ connectionString: restoreUrl.href });
        await restoreDb.connect();
        const printDirectory = path.join(backupRoot, 'recovered-print');
        try {
          const result = await restoreSmoothiesArchive(restoreDb, archive, {api:target.config.api,serviceKey:target.config.service,printDirectory});
          assert.equal(result.photos,1);
          assert.equal(result.printJournals,1);
          assert.ok(result.restored);
        }
        finally { await restoreDb.end(); }
        const restoredJournal = new DatabaseSync(path.join(printDirectory, 'mock-jobs.sqlite'), { readOnly: true });
        try {
          assert.equal(restoredJournal.prepare("select count(*) as total from jobs where order_id=? and state='submitted'").get(sale.id).total,2);
          const restoredCopy = restoredJournal.prepare("select attempts from jobs where order_id=? and audience='customer' and state='submitted'");
          assert.equal(restoredCopy.get(cutResult.jobs[0].orderId).attempts, 1);
          assert.equal(restoredCopy.get(cutCopyId).attempts, 1);
          assert.equal(restoredCopy.get(copyId).attempts, 1);
        } finally { restoredJournal.close(); }
        const recovered = createClient(target.config.api, target.config.anon, { auth });
        ok(await recovered.auth.signInWithPassword({ email: 'admin@smoothies.local', password: config.password }));
        const file = archive.assets.files.find(file => file.kind === 'photos');
        const restoredPhoto = await fetch(`${target.config.api}/storage/v1/object/public/catalog-photos/${file.name}`);
        assert.equal(restoredPhoto.status,200);
        assert.equal(sha256(Buffer.from(await restoredPhoto.arrayBuffer())),sha256(photo));
        assert.deepEqual(ok(await recovered.rpc('pos_smoothies_opening_plan')).map(row => row.counted),[2.375,0]);
        assert.equal((await target.db.query('select count(*)::int as n from cafe_private.smoothies_recipe_trials')).rows[0].n, 2);
        assert.deepEqual((await target.db.query('select tender_mxn::float8, tender_usd::float8, exchange_rate::float8, change_mxn::float8 from public.orders')).rows,
          [{ tender_mxn: 40, tender_usd: 3, exchange_rate: 20, change_mxn: 10.5 }]);
        assert.equal((await target.db.query("select count(*)::int as n from public.cash_registers where status='closed'")).rows[0].n, 1);
      } finally { await target.cleanup(); }
      console.log('PASS: respaldo cifrado restaurado en otra base, con acceso, venta, corte, recetas, conteos, foto idéntica y el diario de venta, corte y reimpresión.');
    }
    await page.goto(`${base}/admin`);
    const today = page.getByRole('region', { name: 'Resumen de hoy', exact: true });
    await today.getByText('$89.50', { exact: true }).waitFor();
    await today.getByRole('button', { name: 'Actualizar ventas', exact: true }).click();
    await today.getByText('$89.50', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(artifacts, 'POS Smoothies - Hoy en la barra.png') });
    await page.goto(`${base}/admin/productos`);
    await page.locator('summary').filter({ hasText: 'Especial de la semana' }).click();
    await page.getByLabel('Smoothie destacado').waitFor();
    console.log('PASS: exact installed package completed import, catalog, recipe, sale, closing, and full backup restoration with external browser requests blocked.');
  }
} catch (error) {
  const report = { result: 'fail', url: diagnosticPage ? diagnosticUrl(diagnosticPage.url()) : null,
    error: sanitize(error instanceof Error ? error.stack || error.message : error), events: browserEvents,
    body: diagnosticPage ? sanitize(await diagnosticPage.locator('body').innerText({ timeout: 1500 })
      .catch(() => '[unavailable body]')).slice(0, 12_000) : '[page not opened]' };
  await writeFile(path.join(artifacts, 'failure-diagnostics.json'), JSON.stringify(report, null, 2));
  if (diagnosticPage && !diagnosticPage.isClosed())
    await diagnosticPage.screenshot({ path: path.join(artifacts, 'failure.png'),
      mask: diagnosticPage.locator('input,textarea') }).catch(() => {});
  console.error('Acceptance browser failure diagnostics saved in ' + artifacts);
  throw error;
} finally {
  await browser?.close();
  await stack?.cleanup();
}
