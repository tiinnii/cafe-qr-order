const fs = require("fs");
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const BAR_PIN = process.env.BAR_PIN || "1111";
const ORDERS_FILE = path.join(__dirname, "orders.json");
const STATE_FILE = path.join(__dirname, "bar-state.json");

const MENU = [
  { id: 1, name: "Espresso", priceMinor: 120, image: "/images/espresso.jpg" },
  { id: 2, name: "Caffe Latte", priceMinor: 180, image: "/images/latte.jpg" },
  { id: 3, name: "Iced Lemon Tea", priceMinor: 150, image: "/images/iced-tea.jpg" },
  { id: 4, name: "Cappuccino", priceMinor: 190, image: "/images/cappuccino.jpg" },
  { id: 5, name: "Caramel Macchiato", priceMinor: 220, image: "/images/macchiato.jpg" },
  { id: 6, name: "Iced Matcha Latte", priceMinor: 230, image: "/images/matcha.jpg" },
  { id: 7, name: "Coca-Cola", priceMinor: 140, image: "/images/cola.jpg" },
  { id: 8, name: "Sparkling Orange", priceMinor: 150, image: "/images/sparkling.jpg" }
];

function loadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Failed to read ${filePath}:`, err);
    return fallback;
  }
}

function saveJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error(`Failed to write ${filePath}:`, err);
  }
}

let orders = Array.isArray(loadJson(ORDERS_FILE, [])) ? loadJson(ORDERS_FILE, []) : [];
let barState = loadJson(STATE_FILE, {
  activeShift: "1",
  resetTimes: { "1": null, "2": null },
  allDayResetAt: null
});
if (!barState.resetTimes) barState.resetTimes = { "1": null, "2": null };
if (!("allDayResetAt" in barState)) barState.allDayResetAt = null;

let nextOrderId = orders.reduce((max, o) => Math.max(max, Number(o.orderId) || 0), 0) + 1;

function requireBarPin(req, res, next) {
  const pin = String(req.headers["x-bar-pin"] || "");
  if (pin !== BAR_PIN) {
    return res.status(401).json({ error: "Invalid or missing staff PIN." });
  }
  next();
}

// Verify PIN before loading bar data
app.post("/api/bar-auth", (req, res) => {
  const pin = String(req.body.pin || "").trim();
  if (pin !== BAR_PIN) {
    return res.status(401).json({ error: "Incorrect PIN." });
  }
  return res.json({ ok: true });
});

app.get("/api/menu", (req, res) => {
  res.json(MENU);
});

app.get("/api/orders", requireBarPin, (req, res) => {
  res.json(orders);
});

app.get("/api/bar-state", requireBarPin, (req, res) => {
  res.json(barState);
});

app.post("/api/bar-state", requireBarPin, (req, res) => {
  if (req.body.activeShift === "1" || req.body.activeShift === "2") {
    barState.activeShift = req.body.activeShift;
  }
  if (req.body.resetShift === "1" || req.body.resetShift === "2") {
    barState.resetTimes[req.body.resetShift] = new Date().toISOString();
    barState.activeShift = req.body.resetShift;
  }
  if (req.body.resetAllDay === true) {
    barState.allDayResetAt = new Date().toISOString();
  }
  saveJson(STATE_FILE, barState);
  io.emit("bar_state_updated", barState);
  return res.json(barState);
});

app.get("/table/:tableId", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/bar", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "bar.html"));
});

app.post("/api/orders", (req, res) => {
  const tableNumber = String(req.body.tableNumber || "").trim();
  const rawItems = Array.isArray(req.body.items) ? req.body.items : [];

  if (!tableNumber || rawItems.length === 0) {
    return res.status(400).json({ error: "Table number and at least one item are required." });
  }

  const validatedItems = [];
  let totalMinor = 0;

  for (const entry of rawItems) {
    const menuItem = MENU.find((m) => m.id === Number(entry.id));
    const qty = Number(entry.qty);
    if (!menuItem || !Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ error: "Invalid item or quantity." });
    }
    const lineMinor = menuItem.priceMinor * qty;
    totalMinor += lineMinor;
    validatedItems.push({
      id: menuItem.id,
      name: menuItem.name,
      priceMinor: menuItem.priceMinor,
      qty,
      lineMinor
    });
  }

  const order = {
    orderId: nextOrderId++,
    tableNumber,
    items: validatedItems,
    totalMinor,
    shift: barState.activeShift || "1",
    createdAt: new Date().toISOString(),
    status: "NEW"
  };

  orders.unshift(order);
  saveJson(ORDERS_FILE, orders);
  io.emit("new_order", order);

  return res.status(201).json(order);
});

app.patch("/api/orders/:id", requireBarPin, (req, res) => {
  const orderId = Number(req.params.id);
  const order = orders.find((o) => Number(o.orderId) === orderId);
  if (!order) {
    return res.status(404).json({ error: "Order not found." });
  }

  const nextStatus = req.body.status === "DONE" ? "DONE" : "NEW";
  order.status = nextStatus;
  saveJson(ORDERS_FILE, orders);
  io.emit("order_updated", order);

  return res.json(order);
});

app.delete("/api/orders/:id", requireBarPin, (req, res) => {
  const orderId = Number(req.params.id);
  const index = orders.findIndex((o) => Number(o.orderId) === orderId);
  if (index === -1) {
    return res.status(404).json({ error: "Order not found." });
  }

  orders.splice(index, 1);
  saveJson(ORDERS_FILE, orders);
  io.emit("order_deleted", { orderId });

  return res.json({ deleted: true, orderId });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Cafe server running on port ${PORT}`);
});