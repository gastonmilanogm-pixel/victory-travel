// TravelFest Hoja de Ruta v2 - conservar database.js y database.db existentes.
const express = require("express");
const db = require("./database");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const multer = require("multer");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "Admintorre";
const ai = process.env.GEMINI_API_KEY ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY) : null;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const valid = file.mimetype === "application/pdf" || file.mimetype.startsWith("image/");
    cb(valid ? null : new Error("Solo se permiten PDF o imágenes."), valid);
  }
});

app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));

const run = (sql, p=[]) => new Promise((ok, no) => db.run(sql,p,function(e){e?no(e):ok(this)}));
const get = (sql, p=[]) => new Promise((ok, no) => db.get(sql,p,(e,r)=>e?no(e):ok(r)));
const all = (sql, p=[]) => new Promise((ok, no) => db.all(sql,p,(e,r)=>e?no(e):ok(r||[])));
const digits = v => String(v ?? "").replace(/\D/g,"");
const esc = v => String(v ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const hora = () => new Date().toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});

function admin(req,res,next) {
  const h=req.headers.authorization||"";
  let u="",p="";
  try {
    const d=Buffer.from(h.startsWith("Basic ")?h.slice(6):"","base64").toString();
    const i=d.indexOf(":"); if(i>=0){u=d.slice(0,i);p=d.slice(i+1);}
  } catch {}
  const eq=(a,b,n)=>crypto.timingSafeEqual(Buffer.from(String(a).padEnd(n).slice(0,n)),Buffer.from(String(b).padEnd(n).slice(0,n)));
  if(eq(u,ADMIN_USER,128)&&eq(p,ADMIN_PASSWORD,256)) return next();
  res.set("WWW-Authenticate",'Basic realm="TravelFest Torre de Control"');
  res.status(401).send("Acceso restringido.");
}

async function addColumn(table,col,type) {
  const cols=await all(`PRAGMA table_info(${table})`);
  if(!cols.length) throw new Error(`No existe la tabla ${table} en database.js`);
  if(!cols.some(x=>x.name===col)) await run(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}
async function migrate() {
  await addColumn("choferes","vencimiento_licencia","TEXT");
  for(const [c,t] of [["hora_parada","TEXT"],["ubicacion_parada","TEXT"],["parada_bajada","TEXT"],["hora_subida","TEXT"],["lat_subida","REAL"],["lng_subida","REAL"]]) await addColumn("hoja_ruta",c,t);
  for(const [c,t] of [["lat_actual","REAL"],["lng_actual","REAL"],["ultima_actualizacion_gps","TEXT"]]) await addColumn("viajes",c,t);
}
function jsonFromAI(s) {
  const t=String(s||"").replace(/```json/gi,"").replace(/```/g,"").trim();
  const a=t.indexOf("["),b=t.lastIndexOf("]");
  if(a<0||b<=a) throw new Error("Gemini no devolvió un arreglo JSON válido.");
  return JSON.parse(t.slice(a,b+1));
}
async function leerPlanilla(file) {
  if(!ai) throw new Error("Falta GEMINI_API_KEY en Render > Environment.");
  const model=ai.getGenerativeModel({model:MODEL,generationConfig:{responseMimeType:"application/json",temperature:0.1}});
  const prompt=`Leé esta hoja de ruta, lista de pasajeros o DUT argentino. Respondé SOLAMENTE un array JSON con claves: nombre_pasajero,dni_boleto,butaca,parada_subida,parada_bajada,hora_parada,ubicacion_parada.
No inventes datos. Una fila de pasajero por objeto. parada_subida es donde aborda y parada_bajada donde desciende; nunca intercambies ambos campos. dni_boleto: usá DNI solo si está identificado como documento; si no, número de boleto. No confundas boleto, DNI, butaca, interno o código de servicio. Si un campo no se ve, dejalo vacío. Hora en HH:MM. Ignorá resúmenes de paradas, publicidad, pies de página y pasajeros repetidos en páginas duplicadas. Si no hay pasajeros, devolvé [].`;
  const result=await model.generateContent([prompt,{inlineData:{data:file.buffer.toString("base64"),mimeType:file.mimetype}}]);
  return jsonFromAI(result.response.text()).map(p=>{
    if(!p||typeof p!=="object") return null;
    const nombre=String(p.nombre_pasajero||"").trim();
    if(!nombre) return null;
    const parada=String(p.parada_subida||"Terminal").trim();
    return {
      nombre_pasajero:nombre.slice(0,160),
      dni_boleto:String(p.dni_boleto||"S/N").trim().slice(0,40),
      butaca:String(p.butaca||"0").trim().slice(0,20),
      parada_subida:parada.slice(0,120),
      parada_bajada:String(p.parada_bajada||"").trim().slice(0,120),
      hora_parada:String(p.hora_parada||"").trim().slice(0,10),
      ubicacion_parada:String(p.ubicacion_parada||parada).trim().slice(0,160)
    };
  }).filter(Boolean);
}
async function guardarPasajeros(viajeId,lista) {
  let nuevos=0,duplicados=0;
  for(const p of lista) {
    if(p.dni_boleto!=="S/N") {
      const found=await get("SELECT id FROM hoja_ruta WHERE viaje_id=? AND dni_boleto=? LIMIT 1",[viajeId,p.dni_boleto]);
      if(found){duplicados++;continue;}
    }
    await run(`INSERT INTO hoja_ruta
      (viaje_id,dni_boleto,nombre_pasajero,butaca,parada_subida,parada_bajada,hora_parada,ubicacion_parada,estado)
      VALUES(?,?,?,?,?,?,?,?, 'PENDIENTE')`,
      [viajeId,p.dni_boleto,p.nombre_pasajero,p.butaca,p.parada_subida,p.parada_bajada,p.hora_parada,p.ubicacion_parada]);
    nuevos++;
  }
  return {nuevos,duplicados};
}
function html(title,body,js="") {
 return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${esc(title)}</title><style>
 *{box-sizing:border-box}body{margin:0;background:#eef2f7;color:#172033;font:15px Arial,sans-serif}.bar{background:#101827;color:#fff;padding:16px;font-weight:bold}.wrap{max-width:760px;margin:auto;padding:16px 14px 70px}.card{background:#fff;border:1px solid #dbe3ed;border-radius:15px;padding:16px;margin:12px 0}.input{width:100%;padding:13px;border:1px solid #cbd5e1;border-radius:10px;font-size:16px;margin:5px 0}.btn{display:inline-block;width:100%;padding:13px;border:0;border-radius:10px;margin:5px 0;font-weight:bold;font-size:15px;text-align:center;text-decoration:none;cursor:pointer}.yellow{background:#f5b700;color:#172033}.green{background:#16a34a;color:#fff}.red{background:#dc2626;color:#fff}.muted{color:#64748b;font-size:12px}.row{display:flex;gap:8px}.row>*{flex:1;min-width:0}.pax{padding:12px 0;border-bottom:1px solid #e2e8f0;display:flex;gap:8px;align-items:center}.seat{background:#e8eef5;padding:10px;border-radius:8px;font-weight:bold}#map{height:240px;border-radius:12px}.driver{max-width:900px;margin:auto;padding:12px 14px 85px}.driver-top{background:#111c2b;color:white;padding:18px;border-radius:18px;margin:0 0 12px}.driver-top h1{margin:5px 0;font-size:25px}.driver-top p,.driver-top small{color:#cbd5e1}.live{color:#4ade80;font-weight:bold}.map-card{background:#111c2b;color:white;padding:12px;border-radius:18px;margin-bottom:12px}.map-title{display:flex;justify-content:space-between;gap:8px;margin-bottom:8px}.map-title span{font-size:12px;color:#9ca3af}#routeMap{height:300px;border-radius:12px}.map-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.action,.mini{border:0;border-radius:9px;padding:10px 12px;font-weight:bold;cursor:pointer}.action{background:#26364b;color:white}.yellow{background:#fbbf24;color:#111827}.next-stop{background:#1e3a5f;padding:12px;border-radius:10px;margin-top:8px;font-weight:bold}.summary{display:flex;justify-content:space-around;background:white;border-radius:14px;padding:14px;margin:12px 0}.summary div{text-align:center}.summary b{display:block;font-size:22px}.summary small{color:#64748b}.toolbar{display:flex;justify-content:space-between;align-items:center;gap:8px}.stop-card,.scan-card{background:white;border:1px solid #dbe3ed;border-radius:15px;padding:13px;margin:12px 0;box-shadow:0 3px 10px #0f172a12}.stop-head{display:flex;gap:9px;align-items:center}.stop-number{background:#dbeafe;color:#1d4ed8;border-radius:9px;padding:8px;font-weight:bold}.stop-name{flex:1}.stop-time{font-weight:bold;color:#1e40af}.counts{display:flex;gap:16px;margin:10px 0;font-size:13px}.up{color:#059669}.down{color:#dc2626}.pax-info{flex:1;min-width:0}.pax-info small{display:block;color:#64748b}.state{font-size:11px;padding:6px;border-radius:20px}.waiting{background:#fef3c7;color:#92400e}.done{background:#d1fae5;color:#065f46}.absent{background:#fee2e2;color:#991b1b}.mini{font-size:11px;padding:7px}.green{background:#16a34a;color:white}.red{background:#dc2626;color:white}.scan-btn{width:100%;padding:16px;border:0;border-radius:12px;background:#fbbf24;font-weight:bold;font-size:16px}.bottom-nav{position:sticky;bottom:0;background:#fff;padding:12px;display:flex;justify-content:space-around;border-top:1px solid #e2e8f0}.bottom-nav a{color:#334155;text-decoration:none;font-size:12px}
 </style></head><body><div class="bar">🚌 TravelFest · ${esc(title)}</div>${body}${js}</body></html>`;
}
app.get("/health",(req,res)=>res.json({ok:true,version:"0.1.0-beta",aiConfigured:!!ai,model:MODEL,time:new Date().toISOString()}));

app.get("/",(req,res)=>{
 const body=`<main class="wrap"><section class="card"><h1>Acceso de chofer</h1><p class="muted">Ingresá tu DNI. La cámara no es obligatoria.</p>
 <input id="dni" class="input" inputmode="numeric" placeholder="DNI sin puntos"><button class="btn yellow" onclick="validar()">Continuar</button>
 <div id="lic" hidden><h3>Registrar licencia</h3><input id="foto" class="input" type="file" accept="image/*" capture="environment"><button class="btn green" onclick="registrar()">Enviar licencia</button></div>
 <div id="unit" hidden><h3>Seleccionar interno</h3><input id="interno" class="input" placeholder="Número de interno"><button class="btn green" onclick="asignar()">Empezar recorrido</button></div><p id="msg" class="muted"></p></section><p class="muted" style="text-align:center">TravelFest · Hoja de Ruta</p></main>`;
 const js=`<script>let dni="";const msg=t=>document.getElementById("msg").textContent=t;
 async function post(u,d){const r=await fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)});return r.json()}
 async function validar(){dni=document.getElementById("dni").value.replace(/\\\\D/g,"");if(dni.length<6)return msg("DNI inválido");try{const d=await post("/api/login-dni",{dni});if(!d.success)return msg(d.error);document.getElementById("lic").hidden=!d.require_license;document.getElementById("unit").hidden=!!d.require_license;msg(d.require_license?"Chofer nuevo: registrá tu licencia.":"DNI validado.");}catch(e){msg("Error de conexión")}}
 async function registrar(){const f=document.getElementById("foto").files[0];if(!f)return msg("Seleccioná una foto");const fd=new FormData();fd.append("dni",dni);fd.append("fotoLicencia",f);msg("Leyendo licencia...");const r=await fetch("/api/register-driver-foto",{method:"POST",body:fd});const d=await r.json();if(d.success){document.getElementById("lic").hidden=true;document.getElementById("unit").hidden=false;msg("Licencia registrada")}else msg(d.error)}
 async function asignar(){const interno=document.getElementById("interno").value.trim();const d=await post("/api/asignar-interno",{dni,interno});if(d.success)location.href="/viaje/"+d.viaje_id;else msg(d.error)}</script>`;
 res.send(html("Acceso Chofer",body,js));
});

app.post("/api/login-dni",async(req,res)=>{try{const dni=digits(req.body.dni);if(dni.length<6||dni.length>9)return res.json({success:false,error:"DNI inválido"});const c=await get("SELECT dni FROM choferes WHERE dni=?",[dni]);res.json({success:true,require_license:!c,dni});}catch(e){console.error(e);res.status(500).json({success:false,error:"Error consultando choferes"})}});
app.post("/api/register-driver-foto",upload.single("fotoLicencia"),async(req,res)=>{try{
 const dni=digits(req.body.dni);if(dni.length<6||!req.file)return res.status(400).json({success:false,error:"Falta DNI o foto"});
 if(!ai)return res.status(503).json({success:false,error:"Falta GEMINI_API_KEY en Render"});
 const m=ai.getGenerativeModel({model:MODEL});const r=await m.generateContent(["Extraé la fecha de vencimiento de esta licencia argentina. Respondé solo DD/MM/AAAA o NO_LEGIBLE.",{inlineData:{data:req.file.buffer.toString("base64"),mimeType:req.file.mimetype}}]);
 const venc=r.response.text().trim().slice(0,30);await run("INSERT OR REPLACE INTO choferes(dni,nombre,vencimiento_licencia) VALUES(?,?,?)",[dni,"Chofer "+dni,venc]);res.json({success:true,vencimiento:venc});
 }catch(e){console.error("licencia",e);res.status(500).json({success:false,error:"Error al leer licencia: "+e.message})}});

app.post("/api/crear-viaje",admin,async(req,res)=>{try{const {unidad,origen,destino}=req.body;if(!unidad||!origen||!destino)return res.status(400).send("Completá todos los campos");await run("INSERT INTO viajes(chofer_dni,unidad,origen,destino,estado) VALUES('0',?,?,?,'PENDIENTE')",[String(unidad).trim(),String(origen).trim(),String(destino).trim()]);res.redirect("/admin")}catch(e){console.error(e);res.status(500).send("No se pudo crear el viaje")}});
app.post("/api/borrar-viaje",admin,async(req,res)=>{try{await run("DELETE FROM hoja_ruta WHERE viaje_id=?",[req.body.viaje_id]);await run("DELETE FROM viajes WHERE id=?",[req.body.viaje_id]);res.json({success:true})}catch(e){console.error(e);res.status(500).json({success:false})}});
app.post("/api/asignar-interno",async(req,res)=>{try{const dni=digits(req.body.dni),unidad=String(req.body.interno||"").trim();const chofer=await get("SELECT dni FROM choferes WHERE dni=?",[dni]);if(!chofer)return res.json({success:false,error:"Chofer no registrado"});const v=await get("SELECT id FROM viajes WHERE unidad=? AND estado='PENDIENTE' ORDER BY id DESC LIMIT 1",[unidad]);if(!v)return res.json({success:false,error:"Interno sin viaje pendiente"});await run("UPDATE viajes SET chofer_dni=?,estado='EN RUTA' WHERE id=?",[dni,v.id]);res.json({success:true,viaje_id:v.id})}catch(e){console.error(e);res.status(500).json({success:false,error:"Error al asignar"})}});

app.post("/api/subir-planilla/:viaje_id",admin,upload.single("archivoPlanilla"),async(req,res)=>{try{
 if(!req.file)return res.status(400).send("No se recibió archivo");const v=await get("SELECT id FROM viajes WHERE id=?",[req.params.viaje_id]);if(!v)return res.status(404).send("Viaje inexistente");
 const list=await leerPlanilla(req.file);if(!list.length)return res.status(422).send("Gemini no encontró pasajeros. Verificá el archivo.");
 const r=await guardarPasajeros(req.params.viaje_id,list);const dest=req.query.origen==="chofer"?"/viaje/":"/admin/viaje/";res.redirect(`${dest}${req.params.viaje_id}?cargados=${r.nuevos}&duplicados=${r.duplicados}`);
 }catch(e){console.error("ERROR PLANILLA",e);res.status(500).send(`<main style="font:16px Arial;padding:25px"><h2>No se pudo leer la planilla</h2><p>${esc(e.message)}</p><p>Modelo: ${esc(MODEL)}. Revisá GEMINI_API_KEY en Render.</p><a href="javascript:history.back()">Volver</a></main>`)}});

app.post("/api/escanear",async(req,res)=>{try{const {codigo,viaje_id,lat,lng}=req.body;const raw=String(codigo||"").trim();if(!raw||!viaje_id)return res.status(400).json({success:false,error:"Falta código o viaje"});
 let p=await get("SELECT * FROM hoja_ruta WHERE viaje_id=? AND dni_boleto=? LIMIT 1",[viaje_id,raw]);
 if(!p){const d=digits(raw);if(d)p=await get("SELECT * FROM hoja_ruta WHERE viaje_id=? AND REPLACE(REPLACE(dni_boleto,'.',''),'-','')=? LIMIT 1",[viaje_id,d])}
 if(!p&&raw.includes("@")){const a=raw.split("@");for(const x of [a[4],a[1]]){const d=digits(x);if(d.length>=6){p=await get("SELECT * FROM hoja_ruta WHERE viaje_id=? AND REPLACE(REPLACE(dni_boleto,'.',''),'-','')=? LIMIT 1",[viaje_id,d]);if(p)break}}}
 if(!p)return res.json({success:false,error:"No coincide con DNI o boleto de este viaje"});if(p.estado==="A BORDO")return res.json({success:true,duplicado:true,pasajero:{nombre:p.nombre_pasajero,butaca:p.butaca}});
 await run("UPDATE hoja_ruta SET estado='A BORDO',hora_subida=?,lat_subida=?,lng_subida=? WHERE id=?",[hora(),lat??null,lng??null,p.id]);res.json({success:true,pasajero:{nombre:p.nombre_pasajero,butaca:p.butaca}});
 }catch(e){console.error("scan",e);res.status(500).json({success:false,error:"Error al validar el pasajero"})}});
app.post("/api/accion",async(req,res)=>{try{const {id_pasajero,accion,lat,lng}=req.body;const estado=accion==="subida"?"A BORDO":accion==="ausente"?"AUSENTE":"PENDIENTE";await run("UPDATE hoja_ruta SET estado=?,hora_subida=?,lat_subida=?,lng_subida=? WHERE id=?",[estado,estado==="PENDIENTE"?null:hora(),lat??null,lng??null,id_pasajero]);res.json({success:true,estado})}catch(e){console.error(e);res.status(500).json({success:false,error:"No se pudo guardar"})}});
app.post("/api/ubicacion-viaje",async(req,res)=>{try{const {viaje_id,lat,lng}=req.body;const a=Number(lat),b=Number(lng);if(!viaje_id||!Number.isFinite(a)||!Number.isFinite(b))return res.status(400).json({success:false});await run("UPDATE viajes SET lat_actual=?,lng_actual=?,ultima_actualizacion_gps=? WHERE id=?",[a,b,hora(),viaje_id]);res.json({success:true})}catch(e){console.error(e);res.status(500).json({success:false})}});

app.get("/api/ubicaciones",admin,async(req,res)=>{try{const v=await all("SELECT v.*,COUNT(h.id) total_pax,SUM(CASE WHEN h.estado='A BORDO' THEN 1 ELSE 0 END) abordo_pax FROM viajes v LEFT JOIN hoja_ruta h ON h.viaje_id=v.id GROUP BY v.id ORDER BY v.id DESC");res.json({success:true,viajes:v})}catch(e){console.error(e);res.status(500).json({success:false,viajes:[]})}});
app.get("/admin",admin,async(req,res)=>{try{const trips=await all("SELECT v.*,COUNT(h.id) total_pax,SUM(CASE WHEN h.estado='A BORDO' THEN 1 ELSE 0 END) abordo_pax FROM viajes v LEFT JOIN hoja_ruta h ON h.viaje_id=v.id GROUP BY v.id ORDER BY v.id DESC");
 const cards=trips.map(v=>`<article class="card"><h2>Interno ${esc(v.unidad)} · ${esc(v.estado)}</h2><p>${esc(v.origen)} → ${esc(v.destino)}</p><p class="muted">${v.abordo_pax||0}/${v.total_pax||0} a bordo · GPS ${esc(v.ultima_actualizacion_gps||"sin señal")}</p><a class="btn yellow" href="/admin/viaje/${v.id}">Abrir viaje / cargar DUT</a><button class="btn red" onclick="borrar(${v.id})">Eliminar</button></article>`).join("");
 const body=`<main class="wrap"><h1>Torre de Control</h1><section class="card"><h2>Crear recorrido</h2><form method="post" action="/api/crear-viaje"><input class="input" name="unidad" placeholder="Interno" required><div class="row"><input class="input" name="origen" placeholder="Origen" required><input class="input" name="destino" placeholder="Destino" required></div><button class="btn green">Crear</button></form></section><section class="card"><h2>Flota en vivo</h2><div id="map"></div></section>${cards||"<p>No hay viajes cargados</p>"}</main>`;
 const js=`<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><script>const map=L.map("map").setView([-34.6,-58.4],7);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png").addTo(map);const mk={};async function refresh(){try{const d=await(await fetch("/api/ubicaciones")).json();(d.viajes||[]).forEach(v=>{if(v.lat_actual!=null&&v.lng_actual!=null){const pos=[v.lat_actual,v.lng_actual];if(!mk[v.id])mk[v.id]=L.marker(pos).addTo(map);else mk[v.id].setLatLng(pos);mk[v.id].bindPopup("Interno "+v.unidad+"<br>"+v.origen+" → "+v.destino)}})}catch(e){}}async function borrar(id){if(confirm("¿Eliminar viaje?")){await fetch("/api/borrar-viaje",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({viaje_id:id})});location.reload()}}refresh();setInterval(refresh,6000)</script>`;
 res.send(html("Torre de Control",body,js))}catch(e){console.error(e);res.status(500).send("Error al abrir la torre")}});
app.get("/admin/viaje/:id",admin,async(req,res)=>{try{const v=await get("SELECT * FROM viajes WHERE id=?",[req.params.id]);if(!v)return res.status(404).send("Viaje inexistente");const pax=await all("SELECT * FROM hoja_ruta WHERE viaje_id=? ORDER BY hora_parada,butaca",[v.id]);const rows=pax.map(p=>`<div class="pax"><b>${esc(p.butaca)}</b><div style="flex:1"><b>${esc(p.nombre_pasajero)}</b><div class="muted">${esc(p.dni_boleto)} · ${esc(p.parada_subida)} ${esc(p.hora_parada)}</div></div>${esc(p.estado||"PENDIENTE")}</div>`).join("");
 const body=`<main class="wrap"><a href="/admin">← Torre</a><section class="card"><h1>Interno ${esc(v.unidad)}</h1><p>${esc(v.origen)} → ${esc(v.destino)}</p><h2>Cargar DUT / hoja de ruta</h2><form method="post" enctype="multipart/form-data" action="/api/subir-planilla/${v.id}"><input class="input" type="file" name="archivoPlanilla" accept=".pdf,image/*" required><button class="btn green">Leer con IA</button></form><p class="muted">PDF, JPG o PNG · máximo 15 MB · se evitan duplicados.</p></section><section class="card"><h2>Pasajeros (${pax.length})</h2>${rows||"Sin pasajeros cargados"}</section></main>`;res.send(html("Detalle de viaje",body))}catch(e){console.error(e);res.status(500).send("Error al abrir viaje")}});

app.get("/viaje/:viaje_id",async(req,res)=>{try{
 const v=await get("SELECT * FROM viajes WHERE id=?",[req.params.viaje_id]);if(!v)return res.status(404).send("Viaje no encontrado");
 const pax=await all("SELECT * FROM hoja_ruta WHERE viaje_id=? ORDER BY CASE WHEN hora_parada IS NULL OR hora_parada='' THEN 1 ELSE 0 END,hora_parada,id",[v.id]);
 const stopsMap=new Map();
 pax.forEach(p=>{const n=String(p.parada_subida||"Parada sin identificar").trim();if(!stopsMap.has(n))stopsMap.set(n,{name:n,hour:p.hora_parada||"",passengers:[],up:0,down:0});const s=stopsMap.get(n);s.passengers.push(p);if(!["A BORDO","AUSENTE"].includes(p.estado))s.up++;});
 pax.forEach(p=>{const n=String(p.parada_bajada||"").trim();if(n){if(!stopsMap.has(n))stopsMap.set(n,{name:n,hour:"",passengers:[],up:0,down:0});stopsMap.get(n).down++;}});
 const stops=[...stopsMap.values()];
 const cards=stops.map((s,i)=>`<article class="stop-card"><div class="stop-head"><span class="stop-number">${i+1}</span><b class="stop-name">${esc(s.name)}</b><span class="stop-time">${esc(s.hour||"Horario no informado")}</span></div><div class="counts"><span class="up">↑ ${s.up} suben</span><span class="down">↓ ${s.down} bajan</span></div><div class="pax-list">${s.passengers.map(p=>`<div class="pax"><span class="seat">${esc(p.butaca)}</span><div class="pax-info"><b>${esc(p.nombre_pasajero)}</b><small>DNI/Boleto: ${esc(p.dni_boleto)} · Baja: ${esc(p.parada_bajada||"No indicada")}</small></div><span class="state ${p.estado==="A BORDO"?"done":p.estado==="AUSENTE"?"absent":"waiting"}">${esc(p.estado||"PENDIENTE")}</span>${!["A BORDO","AUSENTE"].includes(p.estado)?`<button class="mini green" onclick="act(${p.id},'subida')">Subió</button><button class="mini red" onclick="act(${p.id},'ausente')">Ausente</button>`:""}</div>`).join("")||"<p class='muted'>Sin pasajeros que suban aquí.</p>"}</div></article>`).join("");
 const total=pax.length,abo=pax.filter(p=>p.estado==="A BORDO").length;
 const body=`<main class="driver"><header class="driver-top"><small>APP DE RUTA · EN SERVICIO</small><h1>Hoja de Ruta</h1><p>Interno ${esc(v.unidad)} · ${esc(v.origen)} → ${esc(v.destino)}</p><span class="live">● EN RUTA</span></header><section class="map-card"><div class="map-title"><b>Navegación del recorrido</b><span id="gpsmsg">GPS detenido</span></div><div id="routeMap"></div><div class="map-actions"><button class="action" onclick="startGPS()">Activar GPS</button><button class="action" onclick="toggleVoice()" id="voiceBtn">🔊 Voz activada</button><button class="action" onclick="openGoogle()">Abrir Google Maps</button></div><div id="nextStop" class="next-stop">Activá el GPS para calcular la próxima parada.</div></section><section class="summary"><div><b>${total}</b><small>Pasajeros</small></div><div><b>${stops.length}</b><small>Paradas</small></div><div><b>${abo}/${total}</b><small>A bordo</small></div></section><div class="toolbar"><h2>Itinerario de paradas</h2><button class="action yellow" onclick="notifyTest()">Probar sonido</button></div><section id="stops">${cards||"<p>No hay pasajeros cargados.</p>"}</section><section class="scan-card"><h2>Control de pasajeros</h2><button class="scan-btn" onclick="scan()">▦ ESCANEAR QR / DNI</button><div id="reader"></div><input id="code" class="input" placeholder="DNI o boleto"><button class="action" onclick="manual()">Validar manual</button></section><nav class="bottom-nav"><a href="#stops">☷ Lista completa</a><a href="#routeMap">▧ Ver mapa</a><a href="mailto:operaciones@victorytravel.com?subject=Incidente">⚠ Reportar incidente</a></nav></main>`;
 const js=`<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><script src="https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js"></script><script>
 const id=${Number(v.id)},stops=${JSON.stringify(stops.map(s=>({name:s.name,hour:s.hour,up:s.up,down:s.down}))).replace(/</g,"\\\\u003c")};let watch=null,reader=null,busy=false,voice=true,coords=[],map=null,busMarker=null,alerted=new Set(),lastPos=null;const $=x=>document.getElementById(x);
 function say(t){if(voice&&"speechSynthesis"in window){speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(t);u.lang="es-AR";u.rate=.95;speechSynthesis.speak(u)}}
 function beep(){try{const C=window.AudioContext||window.webkitAudioContext;if(!C)return;const c=new C(),o=c.createOscillator(),g=c.createGain();o.connect(g);g.connect(c.destination);o.frequency.value=880;g.gain.value=.12;o.start();setTimeout(()=>{o.stop();c.close()},350)}catch(e){}}
 function notify(t){beep();say(t);if("Notification"in window&&Notification.permission==="granted")new Notification("APP DE RUTA",{body:t})}
 function notifyTest(){notify("Prueba de sonido. Avisos de paradas activados.")}function toggleVoice(){voice=!voice;$("voiceBtn").textContent=voice?"🔊 Voz activada":"🔇 Voz silenciada";if(voice)notifyTest()}
 function distance(a,b){const R=6371000,x=(b.lat-a.lat)*Math.PI/180,y=(b.lng-a.lng)*Math.PI/180,z=Math.sin(x/2)**2+Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*Math.sin(y/2)**2;return 2*R*Math.asin(Math.sqrt(z))}
 async function locateStops(){for(const s of stops){try{const q=encodeURIComponent(s.name+", Buenos Aires, Argentina");const r=await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&q="+q);const a=await r.json();if(a[0])coords.push({name:s.name,lat:+a[0].lat,lng:+a[0].lon})}catch(e){}await new Promise(r=>setTimeout(r,1100))}if(coords.length){coords.forEach(c=>L.marker([c.lat,c.lng]).addTo(map).bindPopup(c.name));map.fitBounds(L.featureGroup(coords.map(c=>L.marker([c.lat,c.lng]))).getBounds().pad(.15))}}
 function initMap(){map=L.map("routeMap").setView([-37,-57.5],7);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{attribution:"© OpenStreetMap"}).addTo(map);locateStops()}
 function checkAlerts(p){if(!coords.length)return;let n=coords.map(c=>({...c,d:distance(p,c)})).sort((a,b)=>a.d-b.d)[0];$("nextStop").textContent="Próxima parada: "+n.name+" · "+(n.d>1000?(n.d/1000).toFixed(1)+" km":Math.round(n.d)+" m");const info=stops.find(s=>s.name===n.name)||{};if(n.d<=1000&&!alerted.has(n.name+"-1km")){alerted.add(n.name+"-1km");notify("A un kilómetro: "+n.name+". Suben "+(info.up||0)+" y bajan "+(info.down||0)+" pasajeros.")}if(n.d<=100&&!alerted.has(n.name+"-arrive")){alerted.add(n.name+"-arrive");notify("Llegada a "+n.name+".")}}
 async function startGPS(){if(!navigator.geolocation)return $("gpsmsg").textContent="GPS no disponible";if("Notification"in window&&Notification.permission==="default")try{await Notification.requestPermission()}catch(e){}if(watch!==null){navigator.geolocation.clearWatch(watch);watch=null;$("gpsmsg").textContent="GPS detenido";return}watch=navigator.geolocation.watchPosition(p=>{const here={lat:p.coords.latitude,lng:p.coords.longitude};$("gpsmsg").textContent="GPS activo · precisión "+Math.round(p.coords.accuracy)+" m";if(!busMarker)busMarker=L.marker([here.lat,here.lng]).addTo(map).bindPopup("Micro en vivo");else busMarker.setLatLng([here.lat,here.lng]);if(!lastPos)map.setView([here.lat,here.lng],13);lastPos=here;checkAlerts(here);fetch("/api/ubicacion-viaje",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({viaje_id:id,lat:here.lat,lng:here.lng})})},e=>$("gpsmsg").textContent=e.message,{enableHighAccuracy:true,maximumAge:3000,timeout:15000})}
 function openGoogle(){const dest=coords.length?coords[0].name:(stops[0]&&stops[0].name);if(dest)window.open("https://www.google.com/maps/dir/?api=1&destination="+encodeURIComponent(dest)+"&travelmode=driving","_blank")}
 async function pos(){return new Promise(ok=>navigator.geolocation?navigator.geolocation.getCurrentPosition(p=>ok({lat:p.coords.latitude,lng:p.coords.longitude}),()=>ok({}),{enableHighAccuracy:true,timeout:3000}):ok({}))}
 async function send(c){if(busy)return;busy=true;try{const g=await pos(),r=await fetch("/api/escanear",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({codigo:c,viaje_id:id,...g})}),d=await r.json();alert(d.success?(d.duplicado?"Ya estaba a bordo":"Abordaje confirmado: "+d.pasajero.nombre):d.error);if(d.success&&!d.duplicado)location.reload()}catch(e){alert("Error de conexión")}busy=false}
 function manual(){if($("code").value.trim())send($("code").value.trim())}
 async function scan(){try{reader=new Html5Qrcode("reader",{formatsToSupport:[Html5QrcodeSupportedFormats.QR_CODE,Html5QrcodeSupportedFormats.PDF_417,Html5QrcodeSupportedFormats.CODE_128]});await reader.start({facingMode:"environment"},{fps:10,qrbox:{width:280,height:140}},async t=>{try{await reader.stop()}catch(e){}send(t)})}catch(e){alert("No se pudo abrir la cámara. Usá ingreso manual.")}}
 async function act(pid,accion){const g=await pos(),r=await fetch("/api/accion",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id_pasajero:pid,accion,...g})});if(r.ok)location.reload();else alert("No se pudo guardar")}initMap();
 </script>`;
 res.send(html("APP DE RUTA · Chofer",body,js));
}catch(e){console.error(e);res.status(500).send("Error al abrir viaje")}});
app.use((err,req,res,next)=>{console.error("Express:",err);res.status(400).send(esc(err.message||"Error"))});

(async()=>{try{await migrate();app.listen(PORT,"0.0.0.0",()=>console.log(`APP DE RUTA beta 0.1 en puerto ${PORT}; IA ${ai?MODEL:"SIN CLAVE"}`))}catch(e){console.error("Inicio fallido:",e);process.exit(1)}})();
