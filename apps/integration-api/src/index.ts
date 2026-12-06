import express from "express";

const app = express();
const port = Number(process.env.PORT ?? 3003);

app.get("/healthz", (_request, response) => {
  response.status(200).json({ status: "ok", service: "integration-api" });
});

app.listen(port, "0.0.0.0", () => {
  console.log("integration-api listening on port " + port);
});