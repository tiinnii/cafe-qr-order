const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const CAFE_MENU = require("./menu");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const BAR_PIN = process.env.BAR_PIN || "1111";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Flatten CAFE_MENU so items can be looked up quickly by id
const MENU_ITEMS_BY_ID = new Map();
for (const category of CAFE_MENU) {
  for (const item of category.items || []) {
    MENU_ITEMS_BY_ID.set(item.id, {
      ...item,
      categoryId: category.id,
      categoryName: category.name
    });
  }
}

// In-memory state (resets if the server restarts)
let orders = [];
let nextOrderId = 1;
let barState = {
  activeShift: "1",
  resetTimes: { "1": null, "2": null },
  allDayResetAt: null
};

function requireBarPin(req, res, next) {
  const pin = req.headers["x-bar-pin"] || req.body?.pin;
  if (!pin || String(pin).trim() !== String(BAR_PIN)) {
    return res.status(401).json({ error: "Incorrect PIN." });
  }
  next();
}

// Auth endpoint for /bar PIN screen
app.post("/api/bar-auth", (req, res) => {
  const { pin } = req.body || {};
  if (String(pin || "").trim() === String(BAR_PIN)) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: "Incorrect PIN." });
});

// Public menu endpoint for customer ordering page
app.get("/api/menu", (req, res) => {
  res.json(CAFE_MENU);
});

// Serve customer page for /table/:table
app.get("/table/:table", (req, res) => {
  const tableHtml = path.join(__dirname, "public", "table.html");
  const indexHtml = path.join(__dirname, "public", "index.html");
  if (fs.existsSync(tableHtml)) {
    return res.sendFile(tableHtml);
  }
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  return res.status(404).send("Customer page not found in public/.");
});

// Serve staff dashboard for /bar
app.get("/bar", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "bar.html"));
});

// Create a new order from a table
// Expects: { table: 1, items: [{ id: "espresso", qty: 2 }, ...] }
app.post("/api/orders", (req, res) => {
  const tableNum = Number(req.body?.table);
  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

  if (!Number.isInteger(tableNum) || tableNum <= 0) {
    return res.status(400).json({ error: "Invalid table number." });
  }

  const normalizedItems = [];
  let totalMinor = 0;

  for (const entry of rawItems) {
    const qty = Number(entry?.qty ?? entry?.quantity ?? 0);
    if (!Number.isInteger(qty) || qty <= 0) continue;

    const menuItem = MENU_ITEMS_BY_ID.get(entry?.id);
    if (!menuItem) continue;

    // menu.js has price in whole denars (e.g. 60, 100, 200); minor is * 100
    const unitPriceDen = Number(menuItem.price) || 0;
    const unitPriceMinor = Math.round(unitPriceDen * 100);
    const lineTotalMinor = unitPriceMinor * qty;

    totalMinor += lineTotalMinor;
    normalizedItems.push({
      id: menuItem.id,
      name: menuItem.name,
      category: menuItem.categoryName,
      qty,
      priceDen: unitPriceDen,
      priceMinor: unitPriceMinor,
      currency: menuItem.currency || "den"
    });
  }

  if (normalizedItems.length === 0) {
    return res.status(400).json({ error: "Order must contain at least one valid item." });
  }

  const order = {
    id: nextOrderId++,
    table: tableNum,
    shift: barState.activeShift,
    status: "new",
    createdAt: new Date().toISOString(),
    items: normalizedItems,
    totalMinor,
    totalDen: totalMinor / 100,
    currency: "den"
  };

  orders.unshift(order);
  io.emit("order:created", order);
  return res.status(201).json(order);
});

// Protected bar endpoints
app.get("/api/orders", requireBarPin, (req, res) => {
  res.json(orders);
});

app.patch("/api/orders/:id/status", requireBarPin, (req, res) => {
  const orderId = Number(req.params.id);
  const { status } = req.body || {};
  if (!["new", "done"].includes(status)) {
    return res.status(400).json({ error: "Invalid status." });
  }

  const order = orders.find((o) => o.id === orderId);
  if (!order) {
    return res.status(404).json({ error: "Order not found." });
  }

  order.status = status;
  io.emit("order:updated", order);
  return res.json(order);
});

app.delete("/api/orders/:id", requireBarPin, (req, res) => {
  const orderId = Number(req.params.id);
  const beforeLen = orders.length;
  orders = orders.filter((o) => o.id !== orderId);

  if (orders.length === beforeLen) {
    return res.status(404).json({ error: "Order not found." });
  }

  io.emit("order:deleted", { id: orderId });
  return res.json({ ok: true, id: orderId });
});

app.get("/api/bar-state", requireBarPin, (req, res) => {
  res.json(barState);
});

app.post("/api/bar-state/shift", requireBarPin, (req, res) => {
  const { shift } = req.body || {};
  if (!["1", "2"].includes(String(shift))) {
    return res.status(400).json({ error: "Shift must be '1' or '2'." });
  }
  barState.activeShift = String(shift);
  io.emit("bar-state:updated", barState);
  return res.json(barState);
});

app.post("/api/bar-state/reset-shift", requireBarPin, (req, res) => {
  const shift = String(req.body?.shift || barState.activeShift);
  if (!["1", "2"].includes(shift)) {
    return res.status(400).json({ error: "Shift must be '1' or '2'." });
  }
  barState.resetTimes[shift] = new Date().toISOString();
  io.emit("bar-state:updated", barState);
  return res.json(barState);
});

app.post("/api/bar-state/reset-day", requireBarPin, (req, res) => {
  const now = new Date().toISOString();
  barState.allDayResetAt = now;
  barState.resetTimes["1"] = now;
  barState.resetTimes["2"] = now;
  io.emit("bar-state:updated", barState);
  return res.json(barState);
});

io.on("connection", (socket) => {
  socket.emit("init:state", { orders, barState });
});

server.listen(PORT, () => {
  console.log(`Cafe QR Order server running on port ${PORT}`);
});