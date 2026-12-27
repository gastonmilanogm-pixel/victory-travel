const sqlite3 = require('sqlite3').verbose();

const db = new sqlite3.Database('./victory.db');

db.serialize(() => {

  db.run(`CREATE TABLE IF NOT EXISTS choferes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dni TEXT UNIQUE,
    nombre TEXT,
    vencimiento_registro TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS viajes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chofer_dni TEXT,
    unidad TEXT,
    origen TEXT,
    destino TEXT,
    fecha TEXT,
    estado TEXT DEFAULT 'PENDIENTE'
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS hoja_ruta (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    viaje_id INTEGER,
    dni_boleto TEXT,
    nombre_pasajero TEXT,
    butaca TEXT,
    parada_subida TEXT,
    parada_bajada TEXT,
    estado TEXT DEFAULT 'PENDIENTE',
    hora_subida TEXT,
    lat_subida REAL,
    lng_subida REAL,
    hora_bajada TEXT,
    lat_bajada REAL,
    lng_bajada REAL,
    observaciones TEXT
  )`);

});

module.exports = db;
