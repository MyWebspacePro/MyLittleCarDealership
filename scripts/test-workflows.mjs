import assert from 'node:assert/strict';
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const base = new URL(process.env.SMOKE_BASE_URL ?? "http://localhost:8080");
const workerToken = process.env.PRICECHECK_TOKEN;
if (process.env.SMOKE_ALLOW_DATA_CHANGES !== "1" || !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) || !workerToken) {
  throw new Error("Für den Test einen lokalen Wegwerf-Stack, SMOKE_ALLOW_DATA_CHANGES=1 und seinen PRICECHECK_TOKEN konfigurieren.");
}
const output = process.env.SMOKE_OUTPUT_DIR;
if (output) await mkdir(output, { recursive: true });
async function saveArtifact(name, data) {
  if (output) await writeFile(path.join(output, name), data);
}
const run = Date.now().toString(36);
const image = new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')], {type:'image/png'});
let checked = 0;

async function request(method, path, {body, token, cookie, headers} = {}) {
  return fetch(new URL(path, base), {
    method, redirect: "error", signal: AbortSignal.timeout(12_000),
    headers: {
      ...((body && !(body instanceof FormData)) ? {'Content-Type':'application/json'} : {}),
      ...(token ? {Authorization: 'Bearer ' + token} : {}),
      ...(cookie ? {Cookie: cookie} : {}), ...headers,
    },
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
}

async function check(method, path, expected, options) {
  const res = await request(method, path, options);
  assert.equal(res.status, expected, `${method} ${path}: ${res.status} ${res.status >= 400 ? await res.clone().text() : ''}`);
  checked++;
  return res;
}
async function json(method, path, expected, options) {
  return (await check(method, path, expected, options)).json();
}
const sessionCookie = (response) => response.headers.get('set-cookie')?.split(';')[0];
const login = (email, password = 'changeme') => check('POST', '/api/auth/login', 200, {body:{email,password}});

await check('GET', '/api/health', 200);
for (const path of ['/users','/vehicles','/settings','/invoices','/contacts','/leads','/emails','/appointments','/reports']) {
  await check('GET', '/api' + path, 401);
}
await check('POST','/api/auth/login',400,{body:{email:7,password:'test'}});
for (let attempt = 0; attempt < 6; attempt++) {
  await check('POST','/api/auth/login',attempt === 5 ? 429 : 401,{body:{email:'unbekannt-'+run+'@example.test',password:'test'}});
}
const admin = await login('chef@mylittlecardealership.ch');
const adminCookie = sessionCookie(admin);
assert.match(admin.headers.get('set-cookie'), /HttpOnly/i);
assert.match(admin.headers.get('set-cookie'), /SameSite=Strict/i);
const {accessToken: token, user} = await admin.json();
const opt = (body) => ({token,body});
const sales = await login('verkauf@mylittlecardealership.ch');
const {accessToken:salesToken} = await sales.json();
await check('PUT','/api/settings',403,{token:salesToken,body:{}});
await check('POST','/api/users',403,{token:salesToken,body:{}});
await check('POST','/api/emails/simulate',403,{token:salesToken,body:{}});
await check('PUT','/api/users/'+user.id,400,opt({role:'SALES'}));
const newSales = await json('POST','/api/users',201,opt({email:run+'@example.test',name:'QA Verkauf',password:'local-only-password',role:'ADMIN'}));
const newLogin = await login(newSales.email,'local-only-password');
const {accessToken:newToken} = await newLogin.json();
const secondLogin = await login(newSales.email,'local-only-password');
const {accessToken:secondToken} = await secondLogin.json();
await check('PUT','/api/auth/password',200,{token:newToken,body:{currentPassword:'local-only-password',newPassword:'changed-local-password'}});
await check('GET','/api/auth/me',200,{token:newToken});
await check('GET','/api/auth/me',401,{token:secondToken});
await check('POST','/api/auth/login',401,{body:{email:newSales.email,password:'local-only-password'}});
await check('PUT','/api/users/'+newSales.id,200,opt({role:'SALES'}));
await check('PUT','/api/settings',403,{token:newToken,body:{}});
await check('DELETE','/api/users/'+newSales.id,200,opt());
await check('GET','/api/auth/me',401,{token:newToken});
const [r1, r2] = await Promise.all([request('POST','/api/auth/refresh',{cookie:adminCookie}),request('POST','/api/auth/refresh',{cookie:adminCookie})]);
assert.deepEqual([r1.status,r2.status].sort(), [200,409]);
const refreshCookie = sessionCookie(r1.ok ? r1 : r2);
await check('GET','/api/auth/me',200,opt());
await check('POST','/api/auth/logout',200,{cookie:refreshCookie});
await check('GET','/api/auth/me',401,opt());
const adminAgain = await login('chef@mylittlecardealership.ch');
const {accessToken: ua} = await adminAgain.json();
const auth = (body) => ({token:ua, body});
console.log('✓ Anmeldung, Rollen, paralleler Refresh, Widerruf');

const cfg = {companyName:'QA Occasionen',addressLine:'Teststrasse 10',zip:'8000',city:'Zürich',vatRateStandard:8.1,vatRateReduced:2.6,paymentDays:0,qrIban:'CH4431999123000889012'};
await check('PUT','/api/settings',400,auth({...cfg,qrIban:'CH0031999123000889012'}));
await check('PUT','/api/settings',200,auth(cfg));
const company = await json('GET','/api/public/company',200);
assert.equal(company.companyName,cfg.companyName);
assert.equal(company.qrIban,undefined);

const publicLead = (photo) => {
  const form=new FormData();
  for(const [k,v] of Object.entries({sellerName:'QA Verkäufer '+run,sellerPhone:'079 555 00 00',sellerEmail:run+'@example.test',make:'QA',model:'Öffentlich '+run,trimLevel:'Active',bodyStyle:'KOMBI',doorCount:'5',message:'Private Testnotiz '+run,consent:'true'})) form.append(k,v);
  form.append('photos',photo,'fahrzeug.png');
  return form;
};
const before = await json('GET','/api/leads',200,auth());
await check('POST','/api/public/leads',400,{body:publicLead(new Blob(['kein Bild'],{type:'image/png'}))});
assert.equal((await json('GET','/api/leads',200,auth())).length,before.length);
const lead = await json('POST','/api/public/leads',201,{body:publicLead(image)});
const leadDetail = await json('GET','/api/leads/'+lead.id,200,auth());
const leadFile = leadDetail.files[0];
await check('GET',`/api/leads/${lead.id}/files/${leadFile.id}`,401);
await check('GET',`/api/leads/${lead.id}/files/${leadFile.id}`,200,auth());
const conversion = auth({contact:{firstName:'QA',lastName:'Verkäufer'},vehicle:{make:'QA',model:'Öffentlich '+run,targetSalePrice:3400}});
const conversions = await Promise.all([request('POST',`/api/leads/${lead.id}/convert`,conversion),request('POST',`/api/leads/${lead.id}/convert`,conversion)]);
assert.deepEqual(conversions.map((r)=>r.status).sort(),[201,409]);
const {vehicleId:leadVehicle} = await conversions.find((r) => r.ok).json();
let detail = await json('GET','/api/vehicles/'+leadVehicle,200,auth());
assert.equal(detail.description,null);
assert.equal(detail.trimLevel, "Active");
assert.equal(detail.bodyStyle, "KOMBI");
assert.equal(detail.doorCount, 5);
const photo = detail.photos[0].filename;
await check('GET','/uploads/photos/'+photo,404);
await check('GET','/api/photos/'+photo,401);
await check('GET','/api/photos/'+photo,200,auth());
await check('PATCH',`/api/vehicles/${leadVehicle}/status`,200,auth({status:'VERKAUF'}));
await check('GET','/uploads/photos/'+photo,200);
assert.equal((await json('GET','/api/public/board',200)).find((v)=>v.id===leadVehicle).price,3400);
await check('PATCH',`/api/vehicles/${leadVehicle}/status`,200,auth({status:'ABGESCHLOSSEN'}));
await check('GET','/uploads/photos/'+photo,404);
console.log('✓ Öffentliches Formular, Rollback, Lead-Übernahme und Fotosichtbarkeit');

const buyer = await json('POST','/api/contacts',201,auth({type:'PRIVAT',firstName:'Anna',lastName:'Prüfung '+run,street:'Testgasse 3',zip:'8001',city:'Zürich',email:'buyer@example.test'}));
await check('POST','/api/vehicles',400,auth({make:'+QA',model:'Test',doorCount:7}));
await check('POST','/api/vehicles',400,auth({make:'+QA',model:'Test',doorCount:6}));
await check('POST','/api/vehicles',400,auth({make:'+QA',model:'Test',doorCount:'6'}));
await check('POST','/api/vehicles',400,auth({make:'+QA',model:'Test',bodyStyle:'unbekannt'}));
const vehicle = await json('POST','/api/vehicles',201,auth({
  make:'+QA',model:'Test;Auto '+run,variant:'Alter Typ',plates:'SH 99999',
  trimLevel:' Comfort '+run+' ',bodyStyle:'SUV',doorCount:5,targetSalePrice:11000,
}));
const vehiclePath = '/api/vehicles/' + vehicle.id;
assert.equal(vehicle.trimLevel, 'Comfort '+run);
const trimMatches = await json('GET','/api/vehicles?q='+encodeURIComponent(vehicle.trimLevel),200,auth());
assert.equal(trimMatches[0].id,vehicle.id);
const clearedSpecs = await json('PUT',vehiclePath,200,auth({bodyStyle:'',doorCount:''}));
assert.deepEqual([clearedSpecs.bodyStyle,clearedSpecs.doorCount,clearedSpecs.variant,clearedSpecs.plates],[null,null,'Alter Typ','SH 99999']);
await check('PUT',vehiclePath,200,auth({bodyStyle:'SUV',doorCount:5}));
const deal = await json('POST',vehiclePath+'/purchase',201,auth({sellerId:buyer.id,purchasePrice:8000,estimatedSalePrice:11000,targetProfit:1000}));
const purchased = await json('PUT','/api/purchases/'+deal.id,200,auth({status:'ABGESCHLOSSEN',valuationItems:[{kind:'SERVICE',description:'Kontrolle',amount:350}]}));
assert.equal(purchased.recommendedPrice,9650);
detail = await json('GET',vehiclePath,200,auth());
assert.equal(detail.status,'GEKAUFT');
assert.equal(detail.workOrders.length,1);
await check('PUT','/api/workorders/'+detail.workOrders[0].id,200,auth({status:'FERTIG',costActual:300}));
const inquiry = await json('POST',vehiclePath+'/inquiries',201,auth({contactId:buyer.id,channel:'EMAIL',summary:'QA Anfrage'}));
const resolved = await json('PUT','/api/inquiries/'+inquiry.id,200,auth({resolvedAt:new Date().toISOString()}));
assert.equal(resolved.channel,'EMAIL');
const start = new Date(Date.now()+86_400_000).toISOString();
const end = new Date(Date.now()+90_000_000).toISOString();
await check('POST','/api/appointments',400,auth({title:'Fehler',startsAt:end,endsAt:start}));
const appt = await json('POST','/api/appointments',201,auth({title:'Probefahrt '+run,type:'PROBEFAHRT',startsAt:start,endsAt:end,vehicleId:vehicle.id,contactId:buyer.id}));
assert.equal((await json('PUT','/api/appointments/'+appt.id,200,auth({vehicleId:null,status:'ERLEDIGT'}))).vehicleId,null);
assert.equal((await json('GET','/api/appointments',200,auth())).find(x=>x.id===appt.id).type,'PROBEFAHRT');
const communication = await json('POST',`/api/contacts/${buyer.id}/communications`,201,auth({channel:'TELEFON',body:'QA Gespräch',vehicleId:vehicle.id}));
assert.ok((await json('GET',`/api/contacts/${buyer.id}/communications`,200,auth())).some(x=>x.id===communication.id));
const form = new FormData();
form.append('kind','FAHRZEUGAUSWEIS'); form.append('file',image,'fahrzeugausweis.png');
const doc = await json('POST',vehiclePath+'/documents',201,auth(form));
await check('GET',vehiclePath+'/documents/'+doc.id,401);
assert.match((await check('GET',vehiclePath+'/documents/'+doc.id+'?inline=false',200,auth())).headers.get('content-disposition'),/^attachment/);
for (const [route,name] of [['/api/purchases/'+deal.id+'/offer-pdf','angebot'],['/api/purchases/'+deal.id+'/contract-pdf','ankauf'],[vehiclePath+'/board-pdf','tafel']]) {
  const doc = await json('POST',route,201,auth());
  const pdf = Buffer.from(await (await check('GET','/api/documents/'+doc.id,200,auth())).arrayBuffer());
  assert.equal(pdf.subarray(0,4).toString(),'%PDF');
  await saveArtifact(name + '.pdf', pdf);
}
console.log('✓ CRM, Termine, Ankauf, Kalkulation, Aufbereitung und Belege');

const queue = {headers:{'x-service-token':workerToken}};
await check('GET','/api/internal/price-check/queue',401);
await check('POST',vehiclePath+'/price-check',200,auth());
const job = (await json('GET','/api/internal/price-check/queue',200,queue)).vehicles.find(v => v.id === vehicle.id);
assert.ok(job);
const result = {vehicleId: vehicle.id, comps: [{title:'QA Vergleich',price:11000,url:'https://example.test/listing'}]};
await check('POST','/api/internal/price-check/result',409,{...queue,body:{...result,queuedVersion:'2000-01-01T00:00:00.000Z'}});
await check('POST','/api/internal/price-check/result',200,{...queue,body:{...result,queuedVersion:job.updatedAt}});
const price = await json('GET',vehiclePath+'/price-check',200,auth());
assert.equal(price.comps.length,1); assert.equal(price.status,'FERTIG');
await check('POST','/api/ai/extract-ausweis',503,auth(form));
const email = await json('POST','/api/emails/simulate',201,auth({fromEmail:buyer.email,fromName:'QA Test',subject:'Testmail '+run,body:'Synthetische Nachricht'}));
const emailUrl='/api/emails/'+email.id;
await check('POST',emailUrl+'/convert',200,auth());
await check('POST',emailUrl+'/convert',409,auth());
assert.equal((await json('PUT',emailUrl+'/seen',200,auth())).status,'ZUGEORDNET');
console.log('✓ Posteingang, Preis-Check-API und KI-Ersatzpfad');

const sale = await json('PUT',vehiclePath+'/sale',200,auth({buyerId:buyer.id,salePrice:10000}));
assert.equal(sale.salePrice,10000);
await check('POST',vehiclePath+'/addons',200,auth({name:'Servicepaket',price:500}));
const contract = await json('POST',vehiclePath+'/kaufvertrag-pdf',200,auth());
const salePdf = Buffer.from(await (await check('GET','/api/documents/'+contract.id,200,auth())).arrayBuffer());
await saveArtifact('sale-contract.pdf', salePdf);
await check('DELETE', vehiclePath, 409, auth());
const invoices = await Promise.all([request('POST',vehiclePath+'/invoice',auth({fees:[{description:'Gebühr',amount:20}]})),request('POST',vehiclePath+'/invoice',auth({fees:[{description:'Gebühr',amount:20}]}))]);
assert.deepEqual(invoices.map(r=>r.status).sort(),[200,409]);
const {invoice}=await invoices.find(r=>r.ok).json();
assert.equal(invoice.totalAmount,10520);
assert.match(invoice.qrReference,/^\d{27}$/);
const pdfBytes = Buffer.from(await (await check('GET',`/api/invoices/${invoice.id}/pdf`,200,auth())).arrayBuffer());
assert.equal(pdfBytes.subarray(0,4).toString(),'%PDF');
await saveArtifact('invoice.pdf', pdfBytes);
if (process.env.SMOKE_TEST_SMTP === "1") {
  await check('POST',`/api/invoices/${invoice.id}/email`,200,auth({to:'buyer@example.test'}));
}
const paid = await json('POST','/api/payments',200,auth({saleDealId:sale.id,amount:10520}));
assert.equal((await json('GET','/api/invoices',200,auth())).find(i=>i.id===invoice.id).status,'BEZAHLT');
await check('DELETE','/api/payments/'+paid.id,204,auth());
assert.equal((await json('GET','/api/invoices',200,auth())).find(i=>i.id===invoice.id).status,'VERSANDT');
await check('POST',`/api/invoices/${invoice.id}/reminder`,400,auth({level:2}));
const rm = await json('POST',`/api/invoices/${invoice.id}/reminder`,200,auth({level:1}));
assert.ok(rm.documentId);
const reminderPdf = Buffer.from(await (await check('GET','/api/documents/'+rm.documentId,200,auth())).arrayBuffer());
await saveArtifact('reminder.pdf', reminderPdf);
await check('POST',`/api/invoices/${invoice.id}/reminder`,400,auth({level:2}));
const cash = await json('POST','/api/payments',200,auth({saleDealId:sale.id,amount:99999,method:'BAR'}));
await check('POST','/api/payments',400,auth({saleDealId:sale.id,amount:1,method:'BAR'}));
await check('DELETE','/api/payments/'+cash.id,204,auth());
const credit = await json('POST',`/api/invoices/${invoice.id}/credit-note`,200,auth({reason:'Synthetischer Prüfvorgang'}));
await check('POST',`/api/invoices/${invoice.id}/credit-note`,409,auth({reason:'Synthetischer Prüfvorgang'}));
const creditPdf = Buffer.from(await (await check('GET',`/api/invoices/${credit.invoice.id}/pdf`,200,auth())).arrayBuffer());
await saveArtifact('credit.pdf', creditPdf);
const csv = await (await check('GET','/api/reports/buchhaltung.csv',200,auth())).text();
assert.ok(csv.includes("'+QA;\"Test;Auto "+run+"\""));
assert.ok(csv.includes('Ausstattungslinie;Karosserieform;AnzahlTueren'));
assert.ok(csv.includes(';Comfort '+run+';SUV;5'));
assert.ok((await json('GET','/api/reports',200,auth())).deckungsbeitrag.some(x=>x.vehicleId===vehicle.id));
console.log('✓ Verkauf, QR-Rechnung, Zahlungen, Mahnung, Gutschrift, CSV und Cockpit');
await saveArtifact('fixture.json', JSON.stringify({vehicleId:vehicle.id,leadVehicleId:leadVehicle, contactId:buyer.id}));
console.log(`${checked} HTTP-Prüfungen plus zusätzliche Zustands- und Parallelitätsprüfungen bestanden.`);
