import express from "express";

const app = express();
const port = Number(process.env.PORT ?? 3002);

app.get("/healthz", (_request, response) => {
  response.status(200).json({ status: "ok", service: "examination-api" });
});

app.listen(port, "0.0.0.0", () => {
  console.log("examination-api listening on port " + port);
});