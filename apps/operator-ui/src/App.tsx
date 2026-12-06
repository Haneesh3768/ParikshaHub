import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

type Page = "overview" | "scans" | "lookup" | "exam-ops" | "scenarios";
type DemoRole = "candidate" | "board_admin" | "operations" | "department";
type DemoUser = { username: string; role: DemoRole };
type Json = Record<string, any>;
type ServiceState = { name: string; url: string; ok: boolean; detail?: string };

const examApi = "/api/examination";
const candidateApi = "/api/candidate";
const integrationApi = "/api/integration";
const scenarios = [
  "payment-duplicate", "allocation", "admit-cards", "center-cancellation", "admit-card-photo-reissue",
  "objection-refunds", "scan-ingestion", "scoring-revisions", "scoring-recovery-results",
  "notification-fallback", "randomized-invariants", "result-read-load",
];

async function request<T = Json>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body as T;
}

async function post<T = Json>(url: string, value: unknown): Promise<T> {
  return request<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
}

const shortId = (value?: string) => value ? `${value.slice(0, 8)}...${value.slice(-4)}` : "-";
const date = (value?: string) => value ? new Date(value).toLocaleString() : "-";
const jsonText = (value: unknown) => JSON.stringify(value, null, 2);

type IconName = "overview" | "scans" | "search" | "exam" | "scenarios" | "refresh" | "service";

function Icon({ name }: { name: IconName }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "overview" && <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></>}
    {name === "scans" && <><path d="M7 3.5h7l4 4v13H7z" /><path d="M14 3.5v5h5M10 13h5M10 16.5h5" /></>}
    {name === "search" && <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></>}
    {name === "exam" && <><rect x="5" y="4.5" width="14" height="17" rx="2" /><path d="M9 4.5v-1h6v1M8.5 10h7M8.5 14h7M8.5 18h4" /></>}
    {name === "scenarios" && <><circle cx="12" cy="12" r="9" /><path d="m10 8.5 6 3.5-6 3.5z" /></>}
    {name === "refresh" && <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.6 9a7 7 0 0 1 11.7-2L20 12M4 12l2.7 5a7 7 0 0 0 11.7-2" /></>}
    {name === "service" && <><path d="M3 12h4l2.2-5 4.1 10 2.2-5H21" /></>}
  </svg>;
}

function Login({ onLogin }: { onLogin: (user: DemoUser) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError("");
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      const response = await fetch("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(values) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error === "invalid_demo_credentials" ? "That username and password do not match." : body.error ?? "Sign in failed.");
      onLogin(body as DemoUser);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Sign in failed."); }
    finally { setBusy(false); }
  }
  return <main className="login-page"><section className="login-card"><div className="brand login-brand"><div className="brand-mark">P</div><div><b>ParikshaHub</b><small>Assessment demo</small></div></div><h1>Sign in to the demo</h1><p>Choose a role account to open its dashboard.</p><form className="login-form" onSubmit={(event) => void submit(event)}><label>Username<select name="username" defaultValue="candidate"><option value="candidate">Candidate</option><option value="board-admin">Board Admin</option><option value="operations">Operations</option><option value="department">Department</option></select></label><label>Password<input name="password" type="password" autoComplete="current-password" required /></label>{error && <div className="login-error" role="alert">{error}</div>}<button className="button primary" disabled={busy}>{busy ? "Signing in..." : "Sign in"}</button></form><details className="demo-credentials"><summary>Show local demo credentials</summary><p>Candidate: <code>candidate / demo-candidate</code></p><p>Board Admin: <code>board-admin / demo-board</code></p><p>Operations: <code>operations / demo-operations</code></p><p>Department: <code>department / demo-department</code></p></details><small className="login-footnote">Synthetic assessment data only. These shared demo accounts are not for real candidate records.</small></section></main>;
}

function App() {
  const [page, setPage] = useState<Page>("overview");
  const [user, setUser] = useState<DemoUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [services, setServices] = useState<ServiceState[]>([]);
  const [allocation, setAllocation] = useState<Json | null>(null);
  const [cards, setCards] = useState<Json | null>(null);
  const [quarantine, setQuarantine] = useState<Json[]>([]);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState("");

  const refreshHealth = useCallback(async () => {
    const items = [
      { name: "Candidate API", url: candidateApi },
      { name: "Examination API", url: examApi },
      { name: "Integration API", url: integrationApi },
    ];
    const states = await Promise.all(items.map(async (item) => {
      try {
        const result = await request<Json>(`${item.url}/healthz`);
        return { ...item, ok: result.status === "ok", detail: result.service };
      } catch (error) {
        return { ...item, ok: false, detail: error instanceof Error ? error.message : "unavailable" };
      }
    }));
    setServices(states);
  }, []);

  const refreshAllocation = useCallback(async () => {
    try {
      const result = await request<Json>(`${examApi}/allocation/current`);
      setAllocation(result);
      try { setCards(await request<Json>(`${examApi}/admit-cards/jobs?runId=${encodeURIComponent(result.run.id)}`)); }
      catch { setCards({ jobs: [], cards: [] }); }
    } catch {
      setAllocation(null);
      setCards(null);
    }
  }, []);

  const refreshQuarantine = useCallback(async () => {
    try {
      const result = await request<Json>(`${examApi}/scans/quarantine?limit=100&offset=0`);
      setQuarantine(result.items ?? []);
    } catch (error) { notify(error instanceof Error ? error.message : "Could not load quarantine queue"); }
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    await refreshHealth();
    if (user && (user.role === "board_admin" || user.role === "operations")) await Promise.all([refreshAllocation(), refreshQuarantine()]);
    setLoading(false);
  }, [refreshHealth, refreshAllocation, refreshQuarantine, user]);

  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(""), 2800);
  }

  useEffect(() => {
    let active = true;
    void fetch("/auth/session").then(async (response) => response.ok ? response.json() as Promise<DemoUser> : null).then((session) => { if (active && session) { setUser(session); if (session.role === "candidate" || session.role === "department") setPage("lookup"); } }).catch(() => undefined).finally(() => { if (active) setAuthLoading(false); });
    return () => { active = false; };
  }, []);
  useEffect(() => { if (user) void refreshAll(); }, [refreshAll, user]);

  async function signOut() {
    await fetch("/auth/logout", { method: "POST" });
    setUser(null); setPage("overview"); setServices([]); setAllocation(null); setCards(null); setQuarantine([]);
  }
  function signedIn(nextUser: DemoUser) {
    setUser(nextUser);
    setPage(nextUser.role === "candidate" || nextUser.role === "department" ? "lookup" : "overview");
  }

  const title: Record<Page, string> = {
    overview: "Operations overview", scans: "Scan quarantine review", lookup: "Candidate lookup",
    "exam-ops": "Exam operations", scenarios: "Demo scenarios",
  };

  if (authLoading) return <main className="login-page"><div className="login-loading">Loading demo session...</div></main>;
  if (!user) return <Login onLogin={signedIn} />;

  const navigation: [Page, IconName, string, DemoRole[]][] = ([
    ["overview", "overview", "Overview", ["board_admin", "operations"]],
    ["scans", "scans", "Scan review", ["operations"]],
    ["lookup", "search", user.role === "department" ? "Department results" : "Candidate lookup", ["candidate", "department"]],
    ["exam-ops", "exam", "Exam operations", ["board_admin", "operations"]],
    ["scenarios", "scenarios", "Demo scenarios", ["board_admin", "operations"]],
  ] as [Page, IconName, string, DemoRole[]][]).filter(([, , , roles]) => roles.includes(user.role));

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">P</div><div><b>ParikshaHub</b><small>Operations console</small></div></div>
      <div className="nav-label">Workspace</div>
      <nav>{navigation.map(([key, icon, label]) => <button key={key} className={page === key ? "nav-item active" : "nav-item"} onClick={() => setPage(key)}><span className="nav-icon"><Icon name={icon} /></span>{label}</button>)}</nav>
      <div className="side-note">Signed in as<br /><b>{user.username}</b><br />{user.role.replace("_", " ")}</div>
    </aside>
    <main className="main">
      <header className="topbar"><div><small>ParikshaHub / {title[page]}</small><h1>{title[page]}</h1></div><div className="top-actions"><span className="local-pill">{user.role.replace("_", " ")}</span><button className="button" onClick={() => void refreshAll()}><Icon name="refresh" />{loading ? "Refreshing..." : "Refresh"}</button><button className="button" onClick={() => void signOut()}>Sign out</button></div></header>
      <div className="content">
        {page === "overview" && <Overview services={services} allocation={allocation} cards={cards} quarantine={quarantine} onRefreshAllocation={() => void refreshAllocation()} />}
        {page === "scans" && <ScanReview items={quarantine} onRefresh={() => void refreshQuarantine()} onToast={notify} />}
        {page === "lookup" && <CandidateLookup role={user.role} />}
        {page === "exam-ops" && <ExamOperations onToast={notify} />}
        {page === "scenarios" && <ScenarioList onToast={notify} />}
      </div>
    </main>
    {toast && <div className="toast">{toast}</div>}
  </div>;
}

function PageIntro({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="page-intro"><div><h2>{title}</h2><p>{description}</p></div>{action}</div>;
}

function Panel({ title, subtitle, action, children }: { title: string; subtitle?: string; action?: ReactNode; children: ReactNode }) {
  return <section className="panel"><div className="panel-head"><div><h3>{title}</h3>{subtitle && <p>{subtitle}</p>}</div>{action}</div>{children}</section>;
}

function Overview({ services, allocation, cards, quarantine, onRefreshAllocation }: { services: ServiceState[]; allocation: Json | null; cards: Json | null; quarantine: Json[]; onRefreshAllocation: () => void }) {
  const assignments = allocation?.assignments ?? [];
  const pendingAlerts = quarantine.filter((item) => item.alert?.status === "pending").length;
  const activeCards = (cards?.cards ?? []).filter((card: Json) => card.active).length;
  const counts = (cards?.jobs ?? []).reduce((all: Record<string, number>, job: Json) => ({ ...all, [job.status]: (all[job.status] ?? 0) + 1 }), {});
  return <>
    <PageIntro title="System at a glance" description="Service health, active allocation, card processing, and scan alerts." />
    <div className="service-grid">{services.map((service) => <div className="service-card" key={service.name}><div className="service-icon"><Icon name="service" /></div><div className="service-info"><b>{service.name}</b><small>{service.detail ?? "Checking..."}</small></div><span className={service.ok ? "badge ok" : "badge error"}>{service.ok ? "Online" : "Offline"}</span></div>)}</div>
    <div className="metric-grid">
      <Metric label="Current allocation" value={allocation ? shortId(allocation.run.id) : "-"} detail={allocation?.run.examDate ?? "No active run"} />
      <Metric label="Assigned candidates" value={assignments.length.toLocaleString()} detail="Current allocation run" />
      <Metric label="Pending scan alerts" value={pendingAlerts.toLocaleString()} detail="Awaiting operator review" />
      <Metric label="Active admit cards" value={activeCards.toLocaleString()} detail={`${counts.complete ?? 0} jobs complete`} />
    </div>
    <div className="two-col">
      <Panel title="Current seat allocation" subtitle={allocation ? `Run ${shortId(allocation.run.id)} | ${allocation.run.status} | ${date(allocation.run.createdAt)}` : "No current allocation"} action={<button className="button small" onClick={onRefreshAllocation}>Refresh</button>}>
        {assignments.length ? <div className="table-wrap"><table><thead><tr><th>Candidate</th><th>Center</th><th>Shift</th><th>Seat class</th><th>Preference</th></tr></thead><tbody>{assignments.slice(0, 20).map((item: Json) => <tr key={item.candidateId}><td className="mono">{item.candidateId}</td><td>{item.centerId}</td><td>{item.shiftId}</td><td>{item.seatClass}</td><td>{item.preferenceRank}</td></tr>)}</tbody></table>{assignments.length > 20 && <div className="table-foot">Showing 20 of {assignments.length} assignments.</div>}</div> : <Empty>No allocation yet. Run <code>pnpm scenario:allocation</code>.</Empty>}
      </Panel>
      <Panel title="Admit-card jobs" subtitle="Durable worker status for the current run.">
        {cards?.jobs?.length ? <><div className="mini-metrics"><div><small>Jobs</small><b>{cards.jobs.length}</b></div><div><small>Complete</small><b>{counts.complete ?? 0}</b></div><div><small>Active cards</small><b>{activeCards}</b></div></div><div className="table-wrap"><table><thead><tr><th>Candidate</th><th>Status</th><th>Tries</th></tr></thead><tbody>{cards.jobs.slice(0, 10).map((job: Json) => <tr key={job.id}><td className="mono">{job.candidateId}</td><td>{job.status}</td><td>{job.attempts}</td></tr>)}</tbody></table></div></> : <Empty>No card jobs have been queued for this run.</Empty>}
      </Panel>
    </div>
  </>;
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <div className="metric-card"><small>{label}</small><strong>{value}</strong><span>{detail}</span></div>;
}

function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

function ScanReview({ items, onRefresh, onToast }: { items: Json[]; onRefresh: () => void; onToast: (message: string) => void }) {
  const [saving, setSaving] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>, batchId: string) {
    event.preventDefault(); setSaving(batchId);
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      await post(`${examApi}/scans/batches/${encodeURIComponent(batchId)}/reviews`, { ...values, idempotencyKey: crypto.randomUUID() });
      onToast("Review saved and alert acknowledged"); onRefresh();
    } catch (error) { onToast(error instanceof Error ? error.message : "Review failed"); }
    finally { setSaving(null); }
  }
  return <>
    <PageIntro title="Scan quarantine review" description="Inspect unreadable uploads and record an auditable decision." action={<button className="button" onClick={onRefresh}><Icon name="refresh" />Refresh queue</button>} />
    <div className="notice">A review does not release the original image. Quarantined batches remain blocked from scoring; replacement scans use a new batch. Reviewer IDs are demo values and are not authenticated.</div>
    <div className="queue-list">{items.length ? items.map((item) => <article className="quarantine-card" key={item.batch.id}>
      <div className="queue-head"><div><h3>Batch {shortId(item.batch.id)}</h3><p>{item.batch.quarantineReason ?? "Unreadable scan"} | received {date(item.batch.createdAt)}</p></div><span className={item.alert?.status === "pending" ? "badge pending" : "badge ok"}>{item.alert?.status ?? "alert missing"}</span></div>
      <p className="queue-sub">{item.chunks?.length ?? 0} chunk(s) | batch status <b>{item.batch.status}</b></p>
      {(item.chunks ?? []).map((chunk: Json) => <div className="chunk-row" key={chunk.id}><span>Chunk {chunk.chunkIndex} | {chunk.validImage ? "header valid" : "invalid image header"} | {chunk.byteLength} bytes</span><code>{chunk.checksum.slice(0, 16)}...</code></div>)}
      {(item.reviews ?? []).map((review: Json) => <div className="review-history" key={review.id}><b>{review.decision}</b> | {review.reviewerId} | {date(review.createdAt)}<br />{review.note}</div>)}
      {item.alert?.status === "pending" && <form className="review-form" onSubmit={(event) => void submit(event, item.batch.id)}><label>Reviewer ID<input name="reviewerId" defaultValue="operator-demo-1" required /></label><label>Decision<select name="decision"><option value="rescan_requested">Request a new scan</option><option value="confirmed_unreadable">Confirm unreadable</option></select></label><label className="wide">Review note<textarea name="note" defaultValue="Image could not be read; request a replacement scan." minLength={3} required /></label><button className="button primary small" disabled={saving === item.batch.id}>{saving === item.batch.id ? "Saving..." : "Save review"}</button></form>}
    </article>) : <div className="panel"><Empty>No quarantined scan batches are waiting for review.</Empty></div>}</div>
  </>;
}

function CandidateLookup({ role }: { role: DemoRole }) {
  const [payment, setPayment] = useState<unknown>(null);
  const [result, setResult] = useState<unknown>(null);
  const [busy, setBusy] = useState("");
  const [paymentIdType, setPaymentIdType] = useState("intent");
  async function lookup(event: FormEvent<HTMLFormElement>, mode: "payment" | "result") {
    event.preventDefault(); const values = Object.fromEntries(new FormData(event.currentTarget).entries()); setBusy(mode);
    try {
      const path = mode === "payment"
        ? paymentIdType === "intent"
          ? `${candidateApi}/payment-intents/${encodeURIComponent(String(values.paymentId))}`
          : `${candidateApi}/applications/${encodeURIComponent(String(values.paymentId))}/payment`
        : `${examApi}/results/${encodeURIComponent(String(values.examCode))}/candidates/${encodeURIComponent(String(values.candidateId))}`;
      const data = await request(path); mode === "payment" ? setPayment(data) : setResult(data);
    } catch (error) { mode === "payment" ? setPayment({ error: error instanceof Error ? error.message : "Lookup failed" }) : setResult({ error: error instanceof Error ? error.message : "Lookup failed" }); }
    finally { setBusy(""); }
  }
  return <><PageIntro title={role === "department" ? "Department results" : "Candidate portal"} description={role === "department" ? "Inspect the published result read model for this demo exam." : "Check a local payment intent or a published candidate result."} />
    <div className={role === "candidate" ? "two-col" : "single-col"}>{role === "candidate" && <Panel title="Payment status" subtitle="Use the payment-intent ID printed by the payment scenario, or select application ID."><form className="stack-form" onSubmit={(event) => void lookup(event, "payment")}><label>Look up using<select value={paymentIdType} onChange={event => setPaymentIdType(event.target.value)}><option value="intent">Payment intent ID</option><option value="application">Application ID</option></select></label><label>{paymentIdType === "intent" ? "Payment intent ID" : "Application ID"}<input name="paymentId" placeholder="UUID shown in scenario output" required /></label><button className="button primary" disabled={busy === "payment"}>{busy === "payment" ? "Checking..." : "Check payment"}</button></form>{payment !== null ? <pre className="json-box">{jsonText(payment)}</pre> : null}</Panel>}
      <Panel title="Published result" subtitle="Run pnpm scenario:scoring-recovery-results, then paste its examCode and candidateId here."><form className="stack-form" onSubmit={(event) => void lookup(event, "result")}><label>Exam code<input name="examCode" placeholder="Copy examCode from scenario output" required /></label><label>Candidate ID<input name="candidateId" placeholder="Copy candidateId from scenario output" required /></label><button className="button primary" disabled={busy === "result"}>{busy === "result" ? "Searching..." : "Find result"}</button></form>{result !== null ? <pre className="json-box">{jsonText(result)}</pre> : null}</Panel></div>
  </>;
}

function ExamOperations({ onToast }: { onToast: (message: string) => void }) {
  const [examCode, setExamCode] = useState("");
  const [jobs, setJobs] = useState<unknown>(null);
  const [notifications, setNotifications] = useState<unknown>(null);
  const [reviews, setReviews] = useState<Json[]>([]);
  const [results, setResults] = useState<Json[]>([]);
  const [busy, setBusy] = useState(false);
  async function load(event?: FormEvent) {
    event?.preventDefault(); if (!examCode.trim()) return; setBusy(true);
    const code = encodeURIComponent(examCode.trim());
    const [j, n, r] = await Promise.all([
      request(`${examApi}/scoring/exams/${code}/recalculation-jobs`).catch(error => ({ error: error.message })),
      request(`${examApi}/notifications/exams/${code}/status`).catch(error => ({ error: error.message })),
      request<Json>(`${examApi}/scoring/exams/${code}/manual-review`).catch(error => ({ error: error.message, items: [] })),
    ]);
    setJobs(j); setNotifications(n); setReviews((r as Json).items ?? []); setBusy(false);
  }
  async function loadResults() {
    try { const data = await request<Json>(`${examApi}/results/${encodeURIComponent(examCode.trim())}?limit=100&offset=0`); setResults(data.results ?? []); }
    catch (error) { onToast(error instanceof Error ? error.message : "No published results"); setResults([]); }
  }
  return <><PageIntro title="Exam operations" description="Inspect scoring, manual review, publication, and notification delivery." />
    <Panel title="Select exam"><form className="inline-form" onSubmit={(event) => void load(event)}><label>Exam code<input value={examCode} onChange={event => setExamCode(event.target.value)} placeholder="EXAM-2026" required /></label><button className="button primary" disabled={busy}>{busy ? "Loading..." : "Load status"}</button></form></Panel>
    <div className="two-col"><Panel title="Scoring queue" subtitle="Durable recalculation jobs."><pre className="json-box">{jobs ? jsonText(jobs) : "Enter an exam code."}</pre></Panel><Panel title="Notification status" subtitle="SMS and WhatsApp delivery totals."><pre className="json-box">{notifications ? jsonText(notifications) : "Enter an exam code."}</pre></Panel></div>
    <Panel title="Manual scoring review" subtitle="Answer data flagged for operator review.">{reviews.length ? <DataTable columns={["Candidate", "Reason", "Status"]} rows={reviews.map(item => [item.candidateId, item.item.reason, item.item.status])} /> : <Empty>{jobs ? "No manual review items for this exam." : "Enter an exam code to load reviews."}</Empty>}</Panel>
    <Panel title="Published result rows" subtitle="First 100 candidates from the result read model." action={<button className="button small" onClick={() => void loadResults()} disabled={!examCode.trim()}>Load results</button>}>{results.length ? <DataTable columns={["Rank", "Candidate", "Normalized score", "Shift"]} rows={results.map(row => [row.rank, row.candidateId, (row.normalizedScoreBasisPoints / 100).toFixed(2), row.shiftId])} /> : <Empty>Load published results for this exam.</Empty>}</Panel>
  </>;
}

function DataTable({ columns, rows }: { columns: string[]; rows: (string | number)[][] }) {
  return <div className="table-wrap"><table><thead><tr>{columns.map(column => <th key={column}>{column}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, col) => <td key={col}>{cell}</td>)}</tr>)}</tbody></table></div>;
}

function ScenarioList({ onToast }: { onToast: (message: string) => void }) {
  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); onToast("Command copied"); }
    catch { onToast(command); }
  }
  return <><PageIntro title="Demo scenarios" description="Use these steps to create fake records and see the platform work." /><div className="notice"><b>These are test records.</b> The runners create synthetic candidates, payments, scans, and results in your local Docker databases. No real people, real payment gateway, or real messaging provider is involved. Copy and run a command in a terminal from the repository folder, then return here and refresh.</div><Panel title="What are the IDs?" subtitle="IDs are labels that connect related test records."><ul className="id-help"><li><b>runId</b> identifies one saved seat-allocation run.</li><li><b>paymentIntentId</b> identifies a simulated fee payment. You can paste this directly into Candidate lookup.</li><li><b>examCode</b> identifies an exam's answer key and results.</li><li><b>candidateId</b> identifies one fake candidate inside an exam; the scoring-revisions demo uses <code>candidate-001</code>, while the published-result demo prints its own candidateId.</li></ul></Panel><Panel title="Suggested walkthrough" subtitle="Run these in order; look for the JSON output after each command."><ol className="demo-steps"><li><code>pnpm scenario:allocation</code><span>Creates fake applicants and seats. Check the Overview page.</span></li><li><code>pnpm scenario:admit-cards</code><span>Generates test PDFs. Check the admit-card jobs on Overview.</span></li><li><code>pnpm scenario:scan-ingestion</code><span>Uploads fake image bytes and demonstrates quarantine/review. Check Scan review.</span></li><li><code>pnpm scenario:scoring-revisions</code><span>Demonstrates score revisions but does not publish results. For a published result, run <code>pnpm scenario:scoring-recovery-results</code>; use its <code>examCode</code> and <code>&lt;examCode&gt;-candidate-0</code> in Candidate lookup.</span></li><li><code>pnpm scenario:notification-fallback</code><span>Prints another <code>examCode</code>. Paste it into Exam operations to see delivery status.</span></li><li><code>pnpm scenario:payment-duplicate</code><span>Prints a <code>paymentIntentId</code>. Paste it into Candidate lookup and select Payment intent ID.</span></li></ol></Panel><div className="command-list">{scenarios.map((scenario) => <div className="command-row" key={scenario}><code>pnpm scenario:{scenario}</code><button className="button small" onClick={() => void copy(`pnpm scenario:${scenario}`)}>Copy</button></div>)}</div></>;
}

export default App;


