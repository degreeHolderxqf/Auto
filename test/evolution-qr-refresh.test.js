const assert = require("node:assert/strict");
const { test } = require("node:test");
const handler = require("../src/server.cjs");
const evolutionGoClient = require("../src/services/evolutionGoClient");
const saasAuthRoutes = require("../src/api/saasAuthRoutes");

function createResponse() {
  return {
    headers: {},
    statusCode: null,
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
    }
  };
}

test("QR refresh endpoint only reads the existing instance", async () => {
  const originalGetQrCode = evolutionGoClient.getQrCode;
  const originalAuthenticateLegacyRequest = saasAuthRoutes.authenticateLegacyRequest;
  let callArgs;
  saasAuthRoutes.authenticateLegacyRequest = async () => true;
  evolutionGoClient.getQrCode = async (...args) => {
    callArgs = args;
    return {
      ok: true,
      success: true,
      connected: false,
      instanceName: "job-search",
      qrcode: "fresh-qr",
      profile: "evolution-go"
    };
  };

  try {
    const res = createResponse();
    await handler({ method: "GET", url: "/api/whatsapp/qr", headers: { host: "localhost" } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).qrcode, "fresh-qr");
    assert.deepEqual(callArgs, [null, { createIfMissing: false }]);
  } finally {
    evolutionGoClient.getQrCode = originalGetQrCode;
    saasAuthRoutes.authenticateLegacyRequest = originalAuthenticateLegacyRequest;
  }
});

test("QR refresh checks the current QR before treating a disconnected instance as expired", async () => {
  const originals = {
    getApiConfig: evolutionGoClient.getApiConfig,
    checkHealth: evolutionGoClient.checkHealth,
    getInstances: evolutionGoClient.getInstances,
    findInstance: evolutionGoClient.findInstance,
    getConnectionState: evolutionGoClient.getConnectionState,
    requestQrFromEvolution: evolutionGoClient.requestQrFromEvolution,
    deleteInstance: evolutionGoClient.deleteInstance
  };
  let qrRequests = 0;
  let deleteCalls = 0;
  evolutionGoClient.getApiConfig = () => ({
    apiUrl: "https://evolution.example",
    apiKey: "test-key",
    instanceName: "job-search",
    enabled: true,
    dryRun: false
  });
  evolutionGoClient.checkHealth = async () => ({
    authenticated: true,
    profile: "evolution-go",
    version: "test"
  });
  evolutionGoClient.getInstances = async () => ({ ok: true, instances: [{ name: "job-search" }] });
  evolutionGoClient.findInstance = () => ({ name: "job-search" });
  evolutionGoClient.getConnectionState = async () => ({
    ok: true,
    exists: true,
    connected: false,
    state: "DISCONNECTED",
    instance: { name: "job-search" }
  });
  evolutionGoClient.requestQrFromEvolution = async () => {
    qrRequests += 1;
    return { ok: true, qrcode: "current-qr", instanceName: "job-search" };
  };
  evolutionGoClient.deleteInstance = async () => {
    deleteCalls += 1;
    throw new Error("refresh must not delete an instance");
  };

  try {
    const result = await evolutionGoClient.getQrCode("job-search", { createIfMissing: false });

    assert.equal(result.ok, true);
    assert.equal(result.qrcode, "current-qr");
    assert.equal(qrRequests, 1);
    assert.equal(deleteCalls, 0);
  } finally {
    Object.assign(evolutionGoClient, originals);
  }
});

test("Evolution Go capitalized status fields report a scanned session as connected", () => {
  const parsed = evolutionGoClient.parseConnectionState({
    message: "success",
    data: { Connected: true, LoggedIn: true }
  });

  assert.deepEqual(parsed, { connected: true, state: "CONNECTED" });
});

test("Evolution Go transport connection without login remains in pairing state", () => {
  const parsed = evolutionGoClient.parseConnectionState({
    message: "success",
    data: { Connected: true, LoggedIn: false }
  });

  assert.deepEqual(parsed, { connected: false, state: "CONNECTING" });
});

test("starting a connection preserves an existing disconnected instance while its QR is pending", async () => {
  const originals = {
    getApiConfig: evolutionGoClient.getApiConfig,
    checkHealth: evolutionGoClient.checkHealth,
    getInstances: evolutionGoClient.getInstances,
    findInstance: evolutionGoClient.findInstance,
    getConnectionState: evolutionGoClient.getConnectionState,
    requestQrFromEvolution: evolutionGoClient.requestQrFromEvolution,
    deleteInstance: evolutionGoClient.deleteInstance,
    createInstance: evolutionGoClient.createInstance
  };
  let deleteCalls = 0;
  let createCalls = 0;
  evolutionGoClient.getApiConfig = () => ({
    apiUrl: "https://evolution.example",
    apiKey: "test-key",
    instanceName: "job-search",
    enabled: true,
    dryRun: false
  });
  evolutionGoClient.checkHealth = async () => ({
    authenticated: true,
    profile: "evolution-go",
    version: "test"
  });
  evolutionGoClient.getInstances = async () => ({ ok: true, instances: [{ name: "job-search" }] });
  evolutionGoClient.findInstance = () => ({ name: "job-search" });
  evolutionGoClient.getConnectionState = async () => ({
    ok: true,
    exists: true,
    connected: false,
    state: "DISCONNECTED",
    instance: { name: "job-search" }
  });
  evolutionGoClient.requestQrFromEvolution = async () => ({
    ok: true,
    qrcode: "pending-qr",
    instanceName: "job-search"
  });
  evolutionGoClient.deleteInstance = async () => {
    deleteCalls += 1;
    return { ok: true };
  };
  evolutionGoClient.createInstance = async () => {
    createCalls += 1;
    return { ok: true };
  };

  try {
    const result = await evolutionGoClient.getQrCode("job-search");

    assert.equal(result.ok, true);
    assert.equal(result.qrcode, "pending-qr");
    assert.equal(deleteCalls, 0);
    assert.equal(createCalls, 0);
  } finally {
    Object.assign(evolutionGoClient, originals);
  }
});

test("QR refresh does not create an instance when none exists", async () => {
  const originals = {
    getApiConfig: evolutionGoClient.getApiConfig,
    checkHealth: evolutionGoClient.checkHealth,
    getInstances: evolutionGoClient.getInstances,
    getConnectionState: evolutionGoClient.getConnectionState,
    createInstance: evolutionGoClient.createInstance
  };
  let createCalls = 0;
  evolutionGoClient.getApiConfig = () => ({
    apiUrl: "https://evolution.example",
    apiKey: "test-key",
    instanceName: "job-search",
    enabled: true,
    dryRun: false
  });
  evolutionGoClient.checkHealth = async () => ({
    authenticated: true,
    profile: "evolution-go",
    version: "test"
  });
  evolutionGoClient.getInstances = async () => ({ ok: true, instances: [] });
  evolutionGoClient.getConnectionState = async () => ({
    ok: true,
    exists: false,
    connected: false,
    state: "NOT_CREATED"
  });
  evolutionGoClient.createInstance = async () => {
    createCalls += 1;
    throw new Error("refresh must not create an instance");
  };

  try {
    const result = await evolutionGoClient.getQrCode("job-search", { createIfMissing: false });
    assert.equal(result.ok, false);
    assert.equal(result.error, "INSTANCE_NOT_FOUND");
    assert.equal(createCalls, 0);
  } finally {
    Object.assign(evolutionGoClient, originals);
  }
});

test("Evolution GO QR retrieval starts with the supported read-only QR route", async () => {
  const originalGetApiConfig = evolutionGoClient.getApiConfig;
  const originalRequest = evolutionGoClient.request;
  const originalNormalizeQrResponse = evolutionGoClient.normalizeQrResponse;
  const requests = [];
  evolutionGoClient.getApiConfig = () => ({
    apiUrl: "https://evolution.example",
    apiKey: "test-key",
    instanceName: "job-search",
    enabled: true,
    dryRun: false
  });
  evolutionGoClient.request = async (endpoint, method, body) => {
    requests.push({ endpoint, method, body });
    return { ok: true, status: 200, data: { qrcode: "fresh-qr" } };
  };
  evolutionGoClient.normalizeQrResponse = async () => ({ qrcode: "fresh-qr" });

  try {
    const result = await evolutionGoClient.requestQrFromEvolution(
      "job-search",
      "evolution-go",
      { apiUrl: "https://evolution.example", apiKey: "test-key" }
    );

    assert.equal(result.ok, true);
    assert.deepEqual(requests, [{ endpoint: "/instance/qr", method: "GET", body: null }]);
  } finally {
    evolutionGoClient.getApiConfig = originalGetApiConfig;
    evolutionGoClient.request = originalRequest;
    evolutionGoClient.normalizeQrResponse = originalNormalizeQrResponse;
  }
});
