
// TravelFest Hoja de Ruta v2.2.2
const express = require("express");
const db = require("./database");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const multer = require("multer");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "gemini-3.5-flash-lite";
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

const run = (sql, p = []) => new Promise((ok, no) => db.run(sql, p, function(e) { e ? no(e) : ok(this); }));
const get = (sql, p = []) => new Promise((ok, no) => db.get(sql, p, (e, r) => e ? no(e) : ok(r)));
const all = (sql, p = []) => new Promise((ok, no) => db.all(sql, p, (e, r) => e ? no(e) : ok(r || [])));

const digits = v => String(v ?? "").replace(/\D/g, "");
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));

const hora = () => new Date().toLocaleTimeString("es-AR", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});

function admin(req, res, next) {
  const h = req.headers.authorization || "";
  let u = "", p = "";

  try {
    const d = Buffer.from(h.startsWith("Basic ") ? h.slice(6) : "", "base64").toString();
    const i = d.indexOf(":");
    if (i >= 0) {
      u = d.slice(0, i);
      p = d.slice(i + 1);
    }
  } catch {}

  const eq = (a, b, n) => crypto.timingSafeEqual(
    Buffer.from(String(a).padEnd(n).slice(0, n)),
    Buffer.from(String(b).padEnd(n).slice(0, n))
  );

  if (eq(u, ADMIN_USER, 128) && eq(p, ADMIN_PASSWORD, 256)) return next();

  res.set("WWW-Authenticate", 'Basic realm="TravelFest Torre de Control"');
  res.status(401).send("Acceso restringido.");
}

async function addColumn(table, col, type) {
  const cols = await all(`PRAGMA table_info(${table})`);
  if (!cols.length) throw new Error(`No existe la tabla ${table} en database.js`);
  if (!cols.some(x => x.name === col)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
}

async function migrate() {
  for (const [c, t] of [
    ["hora_parada", "TEXT"],
    ["ubicacion_parada", "TEXT"],
    ["hora_subida", "TEXT"],
    ["lat_subida", "REAL"],
    ["lng_subida", "REAL"]
  ]) await addColumn("hoja_ruta", c, t);

  for (const [c, t] of [
    ["lat_actual", "REAL"],
    ["lng_actual", "REAL"],
    ["ultima_actualizacion_gps", "TEXT"]
  ]) await addColumn("viajes", c, t);
}

function jsonFromAI(s) {
  const t = String(s || "").replace(/```json/gi, "").replace(/```/g, "").trim();
  const a = t.indexOf("[");
  const b = t.lastIndexOf("]");
  if (a < 0 || b <= a) throw new Error("Gemini no devolvió un arreglo JSON válido.");
  return JSON.parse(t.slice(a, b + 1));
}

async function leerPlanilla(file) {
  if (!ai) throw new Error("Falta GEMINI_API_KEY en Render > Environment.");

  const model = ai.getGenerativeModel({
    model: MODEL,
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.1
    }
  });

  const prompt = `Leé esta hoja de ruta, lista de pasajeros o DUT argentino.
Respondé SOLAMENTE un array JSON con claves:
nombre_pasajero,dni_boleto,butaca,parada_subida,hora_parada,ubicacion_parada.

No inventes datos. Una fila de pasajero por objeto.
dni_boleto: usá DNI solo si está identificado como documento; si no, número de boleto.
No confundas boleto, DNI, butaca, interno o código de servicio.
Si un campo no se ve, dejalo vacío. Hora en HH:MM.
Ignorá resúmenes de paradas, publicidad, pies de página y pasajeros repetidos en páginas duplicadas.
Si no hay pasajeros, devolvé [].`;

  const result = await model.generateContent([
    prompt,
    {
      inlineData: {
        data: file.buffer.toString("base64"),
        mimeType: file.mimetype
      }
    }
  ]);

  return jsonFromAI(result.response.text()).map(p => {
    if (!p || typeof p !== "object") return null;

    const nombre = String(p.nombre_pasajero || "").trim();
    if (!nombre) return null;

    const parada = String(p.parada_subida || "Terminal").trim();

    return {
      nombre_pasajero: nombre.slice(0, 160),
      dni_boleto: String(p.dni_boleto || "S/N").trim().slice(0, 40),
      butaca: String(p.butaca || "0").trim().slice(0, 20),
      parada_subida: parada.slice(0, 120),
      hora_parada: String(p.hora_parada || "").trim().slice(0, 10),
      ubicacion_parada: String(p.ubicacion_parada || parada).trim().slice(0, 160)
    };
  }).filter(Boolean);
}

async function guardarPasajeros(viajeId, lista) {
  let nuevos = 0, duplicados = 0;

  for (const p of lista) {
    if (p.dni_boleto !== "S/N") {
      const found = await get(
        "SELECT id FROM hoja_ruta WHERE viaje_id=? AND dni_boleto=? LIMIT 1",
        [viajeId, p.dni_boleto]
      );

      if (found) {
        duplicados++;
        continue;
      }
    }

    await run(`INSERT INTO hoja_ruta
      (viaje_id,dni_boleto,nombre_pasajero,butaca,parada_subida,hora_parada,ubicacion_parada,estado)
      VALUES(?,?,?,?,?,?,?,'PENDIENTE')`,
      [
        viajeId, p.dni_boleto, p.nombre_pasajero, p.butaca,
        p.parada_subida, p.hora_parada, p.ubicacion_parada
      ]
    );

    nuevos++;
  }

  return { nuevos, duplicados };
}

function html(title, body, js = "") {
  return `<!doctype html><html lang="es"><head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>${esc(title)}</title>
  <style>
  *{box-sizing:border-box}
  body{margin:0;background:#eef2f7;color:#172033;font:15px Arial,sans-serif}
  .bar{background:#101827;color:#fff;padding:16px;font-weight:bold}
  .wrap{max-width:760px;margin:auto;padding:16px 14px 70px}
  .card{background:#fff;border:1px solid #dbe3ed;border-radius:15px;padding:16px;margin:12px 0}
  .input{width:100%;padding:13px;border:1px solid #cbd5e1;border-radius:10px;font-size:16px;margin:5px 0}
  .btn{display:inline-block;width:100%;padding:13px;border:0;border-radius:10px;margin:5px 0;font-weight:bold;font-size:15px;text-align:center;text-decoration:none;cursor:pointer}
  .yellow{background:#f5b700;color:#172033}
  .green{background:#16a34a;color:#fff}
  .red{background:#dc2626;color:#fff}
  .muted{color:#64748b;font-size:12px}
  .row{display:flex;gap:8px}
  .row>*{flex:1;min-width:0}
  .pax{padding:12px 0;border-bottom:1px solid #e2e8f0;display:flex;gap:8px;align-items:center}
  .seat{background:#e8eef5;padding:10px;border-radius:8px;font-weight:bold}
  #map{height:240px;border-radius:12px}
  </style></head><body>
  <div class="bar">🚌 TravelFest · ${esc(title)}</div>
  ${body}${js}</body></html>`;
}

app.get("/health", (req, res) => res.json({
  ok: true,
  version: "2.2.2",
  aiConfigured: !!ai,
  model: MODEL,
  time: new Date().toISOString()
}));

app.get("/", (req, res) => {
  const body = `<main class="wrap"><section class="card">
  <h1>Acceso de chofer</h1>
  <p class="muted">Ingresá tu DNI. La cámara no es obligatoria.</p>
  <input id="dni" class="input" inputmode="numeric" placeholder="DNI sin puntos">
  <button class="btn yellow" onclick="validar()">Continuar</button>
  <div id="lic" hidden><h3>Registrar licencia</h3>
  <input id="foto" class="input" type="file" accept="image/*" capture="environment">
  <button class="btn green" onclick="registrar()">Enviar licencia</button></div>
  <div id="unit" hidden><h3>Seleccionar interno</h3>
  <input id="interno" class="input" placeholder="Número de interno">
  <button class="btn green" onclick="asignar()">Empezar recorrido</button></div>
  <p id="msg" class="muted"></p></section>
  <p class="muted" style="text-align:center">TravelFest · Hoja de Ruta</p></main>`;

  const js = `<script>
  let dni="";
  const msg=t=>document.getElementById("msg").textContent=t;

  async function post(u,d){
    const r=await fetch(u,{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify(d)
    });
    return r.json();
  }

  async function validar(){
    dni=document.getElementById("dni").value.replace(/\\D/g,"");
    if(dni.length<6)return msg("DNI inválido");

    try{
      const d=await post("/api/login-dni",{dni});
      if(!d.success)return msg(d.error);
      document.getElementById("lic").hidden=!d.require_license;
      document.getElementById("unit").hidden=!!d.require_license;
      msg(d.require_license?"Chofer nuevo: registrá tu licencia.":"DNI validado.");
    }catch(e){
      msg("Error de conexión");
    }
  }

  async function registrar(){
    const f=document.getElementById("foto").files[0];
    if(!f)return msg("Seleccioná una foto");

    const fd=new FormData();
    fd.append("dni",dni);
    fd.append("fotoLicencia",f);
    msg("Leyendo licencia...");

    try{
      const r=await fetch("/api/register-driver-foto",{method:"POST",body:fd});
      const d=await r.json();
      if(d.success){
        document.getElementById("lic").hidden=true;
        document.getElementById("unit").hidden=false;
        msg("Licencia registrada");
      }else{
        msg(d.error);
      }
    }catch(e){
      msg("Error de conexión al registrar la licencia");
    }
  }

  async function asignar(){
    const interno=document.getElementById("interno").value.trim();
    const d=await post("/api/asignar-interno",{dni,interno});
    if(d.success)location.href="/viaje/"+d.viaje_id;
    else msg(d.error);
  }
  </script>`;

  res.send(html("Acceso Chofer", body, js));
});

app.post("/api/login-dni", async (req, res) => {
  try {
    const dni = digits(req.body.dni);
    if (dni.length < 6 || dni.length > 9) {
      return res.json({ success: false, error: "DNI inválido" });
    }

    const c = await get("SELECT dni FROM choferes WHERE dni=?", [dni]);
    res.json({ success: true, require_license: !c, dni });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: "Error consultando choferes" });
  }
});

app.post("/api/register-driver-foto", upload.single("fotoLicencia"), async (req, res) => {
  try {
    const dni = digits(req.body.dni);
    if (dni.length < 6 || !req.file) {
      return res.status(400).json({ success: false, error: "Falta DNI o foto" });
    }

    if (!ai) {
      return res.status(503).json({ success: false, error: "Falta GEMINI_API_KEY en Render" });
    }

    const m = ai.getGenerativeModel({ model: MODEL });

    const r = await m.generateContent([
      "Extraé la fecha de vencimiento de esta licencia argentina. Respondé solo DD/MM/AAAA o NO_LEGIBLE.",
      {
        inlineData: {
          data: req.file.buffer.toString("base64"),
          mimeType: req.file.mimetype
        }
      }
    ]);

    const venc = r.response.text().trim().slice(0, 30);

    await run(
      "INSERT OR REPLACE INTO choferes(dni,nombre,vencimiento_registro) VALUES(?,?,?)",
      [dni, "Chofer " + dni, venc]
    );

    res.json({ success: true, vencimiento: venc });
  } catch (e) {
    console.error("licencia", e);
    res.status(500).json({
      success: false,
      error: "Error al leer licencia: " + e.message
    });
  }
});

app.post("/api/crear-viaje", admin, async (req, res) => {
  try {
    const { unidad, origen, destino } = req.body;
    if (!unidad || !origen || !destino) {
      return res.status(400).send("Completá todos los campos");
    }

    await run(
      "INSERT INTO viajes(chofer_dni,unidad,origen,destino,estado) VALUES('0',?,?,?,'PENDIENTE')",
      [String(unidad).trim(), String(origen).trim(), String(destino).trim()]
    );

    res.redirect("/admin");
  } catch (e) {
    console.error(e);
    res.status(500).send("No se pudo crear el viaje");
  }
});

app.post("/api/borrar-viaje", admin, async (req, res) => {
  try {
    await run("DELETE FROM hoja_ruta WHERE viaje_id=?", [req.body.viaje_id]);
    await run("DELETE FROM viajes WHERE id=?", [req.body.viaje_id]);
    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false });
  }
});

app.post("/api/asignar-interno", async (req, res) => {
  try {
    const dni = digits(req.body.dni);
    const unidad = String(req.body.interno || "").trim();

    const chofer = await get("SELECT dni FROM choferes WHERE dni=?", [dni]);
    if (!chofer) return res.json({ success: false, error: "Chofer no registrado" });

    const v = await get(
      "SELECT id FROM viajes WHERE unidad=? AND estado='PENDIENTE' ORDER BY id DESC LIMIT 1",
      [unidad]
    );

    if (!v) return res.json({ success: false, error: "Interno sin viaje pendiente" });

    await run("UPDATE viajes SET chofer_dni=?,estado='EN RUTA' WHERE id=?", [dni, v.id]);
    res.json({ success: true, viaje_id: v.id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: "Error al asignar" });
  }
});

app.post("/api/subir-planilla/:viaje_id", admin, upload.single("archivoPlanilla"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).send("No se recibió archivo");

    const v = await get("SELECT id FROM viajes WHERE id=?", [req.params.viaje_id]);
    if (!v) return res.status(404).send("Viaje inexistente");

    const list = await leerPlanilla(req.file);
    if (!list.length) {
      return res.status(422).send("Gemini no encontró pasajeros. Verificá el archivo.");
    }

    const r = await guardarPasajeros(req.params.viaje_id, list);
    const dest = req.query.origen === "chofer" ? "/viaje/" : "/admin/viaje/";

    res.redirect(`${dest}${req.params.viaje_id}?cargados=${r.nuevos}&duplicados=${r.duplicados}`);
  } catch (e) {
    console.error("ERROR PLANILLA", e);
    res.status(500).send(`<main style="font:16px Arial;padding:25px">
      <h2>No se pudo leer la planilla</h2>
      <p>${esc(e.message)}</p>
      <p>Modelo: ${esc(MODEL)}. Revisá GEMINI_API_KEY en Render.</p>
      <a href="javascript:history.back()">Volver</a></main>`);
  }
});

app.post("/api/escanear", async (req, res) => {
  try {
    const { codigo, viaje_id, lat, lng } = req.body;
    const raw = String(codigo || "").trim();

    if (!raw || !viaje_id) {
      return res.status(400).json({ success: false, error: "Falta código o viaje" });
    }

    let p = await get(
      "SELECT * FROM hoja_ruta WHERE viaje_id=? AND dni_boleto=? LIMIT 1",
      [viaje_id, raw]
    );

    if (!p) {
      const d = digits(raw);
      if (d) {
        p = await get(
          "SELECT * FROM hoja_ruta WHERE viaje_id=? AND REPLACE(REPLACE(dni_boleto,'.',''),'-','')=? LIMIT 1",
          [viaje_id, d]
        );
      }
    }

    if (!p && raw.includes("@")) {
      const a = raw.split("@");
      for (const x of [a[4], a[1]]) {
        const d = digits(x);
        if (d.length >= 6) {
          p = await get(
            "SELECT * FROM hoja_ruta WHERE viaje_id=? AND REPLACE(REPLACE(dni_boleto,'.',''),'-','')=? LIMIT 1",
            [viaje_id, d]
          );
          if (p) break;
        }
      }
    }

    if (!p) {
      return res.json({ success: false, error: "No coincide con DNI o boleto de este viaje" });
    }

    if (p.estado === "A BORDO") {
      return res.json({
        success: true,
        duplicado: true,
        pasajero: { nombre: p.nombre_pasajero, butaca: p.butaca }
      });
    }

    await run(
      "UPDATE hoja_ruta SET estado='A BORDO',hora_subida=?,lat_subida=?,lng_subida=? WHERE id=?",
      [hora(), lat ?? null, lng ?? null, p.id]
    );

    res.json({
      success: true,
      pasajero: { nombre: p.nombre_pasajero, butaca: p.butaca }
    });
  } catch (e) {
    console.error("scan", e);
    res.status(500).json({ success: false, error: "Error al validar el pasajero" });
  }
});

app.post("/api/accion", async (req, res) => {
  try {
    const { id_pasajero, accion, lat, lng } = req.body;
    const estado = accion === "subida" ? "A BORDO" : accion === "ausente" ? "AUSENTE" : "PENDIENTE";

    await run(
      "UPDATE hoja_ruta SET estado=?,hora_subida=?,lat_subida=?,lng_subida=? WHERE id=?",
      [estado, estado === "PENDIENTE" ? null : hora(), lat ?? null, lng ?? null, id_pasajero]
    );

    res.json({ success: true, estado });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: "No se pudo guardar" });
  }
});

app.post("/api/ubicacion-viaje", async (req, res) => {
  try {
    const { viaje_id, lat, lng } = req.body;
    const a = Number(lat), b = Number(lng);

    if (!viaje_id || !Number.isFinite(a) || !Number.isFinite(b)) {
      return res.status(400).json({ success: false });
    }

    await run(
      "UPDATE viajes SET lat_actual=?,lng_actual=?,ultima_actualizacion_gps=? WHERE id=?",
      [a, b, hora(), viaje_id]
    );

    res.json({ success: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false });
  }
});

app.get("/api/ubicaciones", admin, async (req, res) => {
  try {
    const v = await all(`SELECT v.*,
      COUNT(h.id) total_pax,
      SUM(CASE WHEN h.estado='A BORDO' THEN 1 ELSE 0 END) abordo_pax
      FROM viajes v LEFT JOIN hoja_ruta h ON h.viaje_id=v.id
      GROUP BY v.id ORDER BY v.id DESC`);

    res.json({ success: true, viajes: v });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, viajes: [] });
  }
});

app.get("/admin", admin, async (req, res) => {
  try {
    const trips = await all(`SELECT v.*,
      COUNT(h.id) total_pax,
      SUM(CASE WHEN h.estado='A BORDO' THEN 1 ELSE 0 END) abordo_pax
      FROM viajes v LEFT JOIN hoja_ruta h ON h.viaje_id=v.id
      GROUP BY v.id ORDER BY v.id DESC`);

    const cards = trips.map(v => `<article class="card">
      <h2>Interno ${esc(v.unidad)} · ${esc(v.estado)}</h2>
      <p>${esc(v.origen)} → ${esc(v.destino)}</p>
      <p class="muted">${v.abordo_pax || 0}/${v.total_pax || 0} a bordo · GPS ${esc(v.ultima_actualizacion_gps || "sin señal")}</p>
      <a class="btn yellow" href="/admin/viaje/${v.id}">Abrir viaje / cargar DUT</a>
      <button class="btn red" onclick="borrar(${v.id})">Eliminar</button>
      </article>`).join("");

    const body = `<main class="wrap">
      <h1>Torre de Control</h1>
      <section class="card"><h2>Crear recorrido</h2>
      <form method="post" action="/api/crear-viaje">
      <input class="input" name="unidad" placeholder="Interno" required>
      <div class="row">
      <input class="input" name="origen" placeholder="Origen" required>
      <input class="input" name="destino" placeholder="Destino" required>
      </div>
      <button class="btn green">Crear</button></form></section>
      <section class="card"><h2>Flota en vivo</h2><div id="map"></div></section>
      ${cards || "<p>No hay viajes cargados</p>"}
      </main>`;

    const js = `<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
    <script>
    const map=L.map("map").setView([-34.6,-58.4],7);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png").addTo(map);
    const mk={};

    async function refresh(){
      try{
        const d=await(await fetch("/api/ubicaciones")).json();
        (d.viajes||[]).forEach(v=>{
          if(v.lat_actual!=null&&v.lng_actual!=null){
            const pos=[v.lat_actual,v.lng_actual];
            if(!mk[v.id])mk[v.id]=L.marker(pos).addTo(map);
            else mk[v.id].setLatLng(pos);
            mk[v.id].bindPopup("Interno "+v.unidad+"<br>"+v.origen+" → "+v.destino);
          }
        });
      }catch(e){}
    }

    async function borrar(id){
      if(confirm("¿Eliminar viaje?")){
        await fetch("/api/borrar-viaje",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({viaje_id:id})
        });
        location.reload();
      }
    }

    refresh();
    setInterval(refresh,6000);
    </script>`;

    res.send(html("Torre de Control", body, js));
  } catch (e) {
    console.error(e);
    res.status(500).send("Error al abrir la torre");
  }
});

app.get("/admin/viaje/:id", admin, async (req, res) => {
  try {
    const v = await get("SELECT * FROM viajes WHERE id=?", [req.params.id]);
    if (!v) return res.status(404).send("Viaje inexistente");

    const pax = await all(
      "SELECT * FROM hoja_ruta WHERE viaje_id=? ORDER BY hora_parada,butaca",
      [v.id]
    );

    const rows = pax.map(p => `<div class="pax">
      <b>${esc(p.butaca)}</b>
      <div style="flex:1"><b>${esc(p.nombre_pasajero)}</b>
      <div class="muted">${esc(p.dni_boleto)} · ${esc(p.parada_subida)} ${esc(p.hora_parada)}</div>
      </div>${esc(p.estado || "PENDIENTE")}</div>`).join("");

    const body = `<main class="wrap">
      <a href="/admin">← Torre</a>
      <section class="card">
      <h1>Interno ${esc(v.unidad)}</h1>
      <p>${esc(v.origen)} → ${esc(v.destino)}</p>
      <h2>Cargar DUT / hoja de ruta</h2>
      <form method="post" enctype="multipart/form-data" action="/api/subir-planilla/${v.id}">
      <input class="input" type="file" name="archivoPlanilla" accept=".pdf,image/*" required>
      <button class="btn green">Leer con IA</button></form>
      <p class="muted">PDF, JPG o PNG · máximo 15 MB · se evitan duplicados.</p>
      </section>
      <section class="card"><h2>Pasajeros (${pax.length})</h2>${rows || "Sin pasajeros cargados"}</section>
      </main>`;

    res.send(html("Detalle de viaje", body));
  } catch (e) {
    console.error(e);
    res.status(500).send("Error al abrir viaje");
  }
});

app.get("/viaje/:viaje_id", async (req, res) => {
  try {
    const v = await get("SELECT * FROM viajes WHERE id=?", [req.params.viaje_id]);
    if (!v) return res.status(404).send("Viaje no encontrado");

    const pax = await all(
      "SELECT * FROM hoja_ruta WHERE viaje_id=? ORDER BY hora_parada,butaca",
      [v.id]
    );

    const pending = pax.filter(p => !["A BORDO", "AUSENTE"].includes(p.estado));

    const rows = pending.map(p => `<div class="pax">
      <div class="seat">${esc(p.butaca)}</div>
      <div style="flex:1"><b>${esc(p.nombre_pasajero)}</b>
      <div class="muted">${esc(p.dni_boleto)} · ${esc(p.parada_subida)} ${esc(p.hora_parada)}</div>
      </div>
      <button class="btn green" style="width:auto" onclick="act(${p.id},'subida')">✓</button>
      <button class="btn red" style="width:auto" onclick="act(${p.id},'ausente')">✕</button>
      </div>`).join("");

    const body = `<main class="wrap">
      <section class="card">
      <h1>Interno ${esc(v.unidad)}</h1>
      <p>${esc(v.origen)} → ${esc(v.destino)}</p>
      <button class="btn yellow" onclick="gps()">Activar / detener GPS</button>
      <p id="gpsmsg" class="muted">GPS detenido</p>
      <button class="btn yellow" onclick="scan()">Escanear QR / PDF417</button>
      <div id="reader"></div>
      <input id="code" class="input" placeholder="DNI o boleto manual">
      <button class="btn" onclick="manual()">Validar manual</button>
      </section>
      <section class="card"><h2>Por abordar (${pending.length})</h2>${rows || "No quedan pasajeros pendientes"}</section>
      <section class="card"><h2>Planilla de pasajeros</h2>
      <p class="muted">La carga del DUT se realiza desde la Torre de Control para proteger la documentación del viaje.</p>
      </section></main>`;

    const js = `<script src="https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js"></script>
    <script>
    const id=${Number(v.id)};
    let watch=null,reader=null,busy=false;

    function pos(){
      return new Promise(ok=>
        navigator.geolocation
        ? navigator.geolocation.getCurrentPosition(
          p=>ok({lat:p.coords.latitude,lng:p.coords.longitude}),
          ()=>ok({}),
          {enableHighAccuracy:true,timeout:2500,maximumAge:10000}
        )
        : ok({})
      );
    }

    async function gps(){
      if(watch!==null){
        navigator.geolocation.clearWatch(watch);
        watch=null;
        gpsmsg.textContent="GPS detenido";
        return;
      }

      watch=navigator.geolocation.watchPosition(
        p=>{
          fetch("/api/ubicacion-viaje",{
            method:"POST",
            headers:{"Content-Type":"application/json"},
            body:JSON.stringify({
              viaje_id:id,
              lat:p.coords.latitude,
              lng:p.coords.longitude
            })
          });
        },
        e=>gpsmsg.textContent=e.message,
        {enableHighAccuracy:true,maximumAge:5000}
      );

      gpsmsg.textContent="GPS activo";
    }

    async function send(code){
      if(busy)return;
      busy=true;
      const g=await pos();

      try{
        const r=await fetch("/api/escanear",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({codigo:code,viaje_id:id,...g})
        });

        const d=await r.json();

        alert(d.success
          ?(d.duplicado?"Ya estaba a bordo":"Abordaje confirmado: "+d.pasajero.nombre)
          :d.error
        );

        if(d.success&&!d.duplicado)location.reload();
      }catch(e){
        alert("Error de conexión");
      }

      busy=false;
    }

    function manual(){
      if(code.value.trim())send(code.value.trim());
    }

    async function scan(){
      try{
        reader=new Html5Qrcode("reader",{
          formatsToSupport:[
            Html5QrcodeSupportedFormats.QR_CODE,
            Html5QrcodeSupportedFormats.PDF_417,
            Html5QrcodeSupportedFormats.CODE_128
          ]
        });

        await reader.start(
          {facingMode:"environment"},
          {fps:10,qrbox:{width:280,height:140}},
          async t=>{
            try{await reader.stop();}catch(e){}
            send(t);
          }
        );
      }catch(e){
        alert("No se pudo abrir la cámara. Usá DNI/boleto manual.");
      }
    }

    async function act(pid,accion){
      const g=await pos();
      const r=await fetch("/api/accion",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({id_pasajero:pid,accion,...g})
      });

      if(r.ok)location.reload();
      else alert("No se pudo guardar");
    }
    </script>`;

    res.send(html("App Chofer", body, js));
  } catch (e) {
    console.error(e);
    res.status(500).send("Error al abrir viaje");
  }
});

app.use((err, req, res, next) => {
  console.error("Express:", err);
  res.status(400).send(esc(err.message || "Error"));
});

(async () => {
  try {
    await migrate();
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`TravelFest v2.2.2 en puerto ${PORT}; IA ${ai ? MODEL : "SIN CLAVE"}`);
    });
  } catch (e) {
    console.error("Inicio fallido:", e);
    process.exit(1);
  }
})();
