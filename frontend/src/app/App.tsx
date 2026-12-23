import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  Layout,
  Menu,
  Row,
  Select,
  Space,
  Statistic,
  Tag,
  Typography,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ClusterOutlined,
  LockOutlined,
  LogoutOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  UserOutlined,
  UserSwitchOutlined,
} from '@ant-design/icons';
const AdmitCardOpsPanel = lazy(() =>
  import('../features/admit-card/AdmitCardOpsPanel').then((m) => ({
    default: m.AdmitCardOpsPanel,
  })),
);
const CandidatePortal = lazy(() =>
  import('../features/candidate/CandidatePortal').then((m) => ({ default: m.CandidatePortal })),
);
const ExamAdminPanel = lazy(() =>
  import('../features/examination/ExamAdminPanel').then((m) => ({ default: m.ExamAdminPanel })),
);
const NotificationsDeptsPanel = lazy(() =>
  import('../features/notifications/NotificationsDeptsPanel').then((m) => ({
    default: m.NotificationsDeptsPanel,
  })),
);
const FinanceSimulatorPanel = lazy(() =>
  import('../features/operations/FinanceSimulatorPanel').then((m) => ({
    default: m.FinanceSimulatorPanel,
  })),
);
const ResultsMeritPanel = lazy(() =>
  import('../features/results/ResultsMeritPanel').then((m) => ({ default: m.ResultsMeritPanel })),
);
const ScanningAttendancePanel = lazy(() =>
  import('../features/scanning/ScanningAttendancePanel').then((m) => ({
    default: m.ScanningAttendancePanel,
  })),
);
const ScoringAnswerKeysPanel = lazy(() =>
  import('../features/scoring/ScoringAnswerKeysPanel').then((m) => ({
    default: m.ScoringAnswerKeysPanel,
  })),
);
import { ROLES, type AuthSession, type Role, type SystemHealthResponse } from '../types';

const { Header, Sider, Content } = Layout;
const { Title, Text, Paragraph } = Typography;

const DEMO_CANDIDATE_A = '11111111-1111-4111-8111-111111111111';
const DEMO_CANDIDATE_B = '22222222-2222-4222-8222-222222222222';
const DEMO_DEPT_ID = '33333333-3333-4333-8333-333333333333';

interface ProbeOutput {
  title: string;
  status: number;
  body: unknown;
}

const NAV_KEYS = [
  'candidate',
  'exam',
  'cards',
  'scanning',
  'scoring',
  'results',
  'notifications',
  'admin',
  'infra',
] as const;
type NavKey = (typeof NAV_KEYS)[number];

export function App() {
  const location = useLocation();
  const navigate = useNavigate();
  const routeSegment = location.pathname.replace(/^\//, '').split('/')[0] ?? '';
  const activeNav: NavKey = (NAV_KEYS as readonly string[]).includes(routeSegment)
    ? (routeSegment as NavKey)
    : 'candidate';
  const setActiveNav = (key: NavKey): void => {
    navigate(`/${key}`);
  };

  const [health, setHealth] = useState<SystemHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [loadingHealth, setLoadingHealth] = useState(false);

  const [selectedRole, setSelectedRole] = useState<Role>('CANDIDATE');
  const [session, setSession] = useState<AuthSession | null>(null);
  const [probeOutput, setProbeOutput] = useState<ProbeOutput | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);

  const fetchHealth = useCallback(async () => {
    setLoadingHealth(true);
    setHealthError(null);
    try {
      const res = await fetch('/api/v1/system/health');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setHealth((await res.json()) as SystemHealthResponse);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Unable to reach API Gateway');
    } finally {
      setLoadingHealth(false);
    }
  }, []);

  const issueDevToken = useCallback(async (role: Role) => {
    setProbeBusy(true);
    try {
      const body: Record<string, string> = { role };
      if (role === 'CANDIDATE') {
        body.candidateId = DEMO_CANDIDATE_A;
        body.sub = DEMO_CANDIDATE_A;
      } else if (role === 'DEPARTMENT_USER') {
        body.departmentId = DEMO_DEPT_ID;
      }
      const res = await fetch('/api/v1/auth/dev-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        // non-JSON fallback
      }
      if (res.ok && typeof json === 'object' && json !== null && 'accessToken' in json) {
        setSession(json as AuthSession);
      }
      setProbeOutput({ title: `Issued RS256 Dev Token (${role})`, status: res.status, body: json });
    } catch (err) {
      setProbeOutput({
        title: `Issued RS256 Dev Token (${role})`,
        status: 0,
        body: { error: err instanceof Error ? err.message : 'Request failed' },
      });
    } finally {
      setProbeBusy(false);
    }
  }, []);

  const runProbe = useCallback(
    async (title: string, path: string, overrideToken?: string) => {
      setProbeBusy(true);
      try {
        const headers: Record<string, string> = {};
        const token = overrideToken ?? session?.accessToken;
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(path, { headers });
        const text = await res.text();
        let json: unknown = text;
        try {
          json = JSON.parse(text) as unknown;
        } catch {
          // non-JSON fallback
        }
        setProbeOutput({ title, status: res.status, body: json });
      } finally {
        setProbeBusy(false);
      }
    },
    [session],
  );

  useEffect(() => {
    void fetchHealth();
  }, [fetchHealth]);

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider
        width={250}
        breakpoint="lg"
        collapsedWidth={64}
        collapsible
        theme="dark"
        style={{ padding: '16px 0' }}
      >
        <div style={{ padding: '0 20px 16px' }}>
          <Title level={4} style={{ color: '#fff', margin: 0 }}>
            ParikshaHub
          </Title>
          <Text style={{ color: '#94a3b8', fontSize: 12 }}>Recruitment Board Platform</Text>
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[activeNav]}
          onClick={({ key }) => setActiveNav(key as NavKey)}
          items={[
            {
              key: 'candidate',
              icon: <UserOutlined />,
              label: 'Candidate Portal',
            },
            {
              key: 'exam',
              icon: <ClusterOutlined />,
              label: 'Exam Admin & Allocation',
            },
            {
              key: 'cards',
              icon: <SafetyCertificateOutlined />,
              label: 'Admit Cards & QR Ops',
            },
            {
              key: 'scanning',
              icon: <CheckCircleOutlined />,
              label: 'Scanning & Attendance',
            },
            {
              key: 'scoring',
              icon: <SettingOutlined />,
              label: 'Scoring & Answer Keys',
            },
            {
              key: 'results',
              icon: <ApiOutlined />,
              label: 'Results & Merit Ops',
            },
            {
              key: 'notifications',
              icon: <LockOutlined />,
              label: 'Notifications & Depts',
            },
            {
              key: 'admin',
              icon: <SettingOutlined />,
              label: 'Finance & Simulator Ops',
            },
            {
              key: 'infra',
              icon: <ApiOutlined />,
              label: 'Infra & RBAC Workbench',
            },
          ]}
        />
      </Sider>

      <Layout>
        <Header
          style={{
            background: '#fff',
            padding: '0 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #e2e8f0',
          }}
        >
          <Space>
            <SafetyCertificateOutlined style={{ color: '#1d4ed8', fontSize: 18 }} />
            <Text strong>Distributed Examination Platform</Text>
            <Tag color="blue">Examination Platform</Tag>
            {session ? (
              <Tag color="purple">
                {session.claims.role} {session.email ? `(${session.email})` : ''}
              </Tag>
            ) : (
              <Tag>Not Signed In</Tag>
            )}
          </Space>

          <Space wrap>
            {import.meta.env.DEV ? (
              <>
                <UserSwitchOutlined />
                <Text type="secondary">Development role:</Text>
                <Select
                  aria-label="Development role switcher"
                  value={selectedRole}
                  style={{ width: 195 }}
                  options={ROLES.map((role) => ({ label: role, value: role }))}
                  onChange={(role: Role) => {
                    void issueDevToken(role).then(() => setSelectedRole(role));
                  }}
                />
                <Button onClick={() => void issueDevToken(selectedRole)}>Issue dev token</Button>
              </>
            ) : null}
            {session ? (
              <Button
                icon={<LogoutOutlined />}
                aria-label="Sign out"
                onClick={() => setSession(null)}
              >
                Sign out
              </Button>
            ) : null}
            <Button
              aria-label="Refresh system status"
              icon={<ReloadOutlined />}
              loading={loadingHealth}
              onClick={() => void fetchHealth()}
            >
              Refresh status
            </Button>
          </Space>
        </Header>

        <Content style={{ padding: 24, background: '#f8fafc' }}>
          <Suspense fallback={<Card loading title="Loading workspace" />}>
            {healthError ? (
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 16 }}
                message="API Gateway Unavailable"
                description={`Failed to query /api/v1/system/health: ${healthError}.`}
              />
            ) : null}

            {activeNav === 'candidate' ? (
              <CandidatePortal
                session={session}
                onAuthenticated={(nextSession) => {
                  setSession(nextSession);
                  setSelectedRole(nextSession.claims.role);
                }}
              />
            ) : null}

            {activeNav === 'exam' ? <ExamAdminPanel session={session} /> : null}

            {activeNav === 'cards' ? <AdmitCardOpsPanel session={session} /> : null}

            {activeNav === 'scanning' ? <ScanningAttendancePanel session={session} /> : null}

            {activeNav === 'scoring' ? <ScoringAnswerKeysPanel session={session} /> : null}

            {activeNav === 'results' ? <ResultsMeritPanel session={session} /> : null}

            {activeNav === 'notifications' ? <NotificationsDeptsPanel session={session} /> : null}

            {activeNav === 'admin' ? <FinanceSimulatorPanel session={session} /> : null}

            {activeNav === 'infra' ? (
              <Space direction="vertical" size={16} style={{ width: '100%' }}>
                <Card
                  title="Infrastructure Readiness (Authoritative Probes)"
                  extra={
                    health ? (
                      <Tag color={health.ready ? 'success' : 'warning'}>
                        {health.ready ? 'ALL SYSTEMS READY' : 'PARTIAL / INFRA DOWN'}
                      </Tag>
                    ) : null
                  }
                >
                  <Row gutter={[16, 16]}>
                    {health ? (
                      Object.entries(health.dependencies).map(([name, dep]) => (
                        <Col xs={24} sm={12} md={6} key={name}>
                          <Card size="small">
                            <Statistic
                              title={name.toUpperCase()}
                              value={dep.ok ? 'HEALTHY' : 'DOWN'}
                              valueStyle={{ color: dep.ok ? '#15803d' : '#b91c1c', fontSize: 18 }}
                              prefix={dep.ok ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
                            />
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {dep.latencyMs !== undefined ? `Latency: ${dep.latencyMs} ms` : ''}
                            </Text>
                          </Card>
                        </Col>
                      ))
                    ) : (
                      <Col span={24}>
                        <Text type="secondary">Loading probe results...</Text>
                      </Col>
                    )}
                  </Row>
                  {health ? (
                    <Descriptions size="small" bordered column={2} style={{ marginTop: 16 }}>
                      <Descriptions.Item label="Scale Profile">
                        <Tag color="geekblue">{health.scaleProfile.name}</Tag>
                      </Descriptions.Item>
                      <Descriptions.Item label="Server Time">{health.serverTime}</Descriptions.Item>
                      <Descriptions.Item label="Correlation ID">
                        <Text code>{health.correlationId ?? '—'}</Text>
                      </Descriptions.Item>
                      <Descriptions.Item label="Trace ID">
                        <Text code>{health.traceId ?? '—'}</Text>
                      </Descriptions.Item>
                    </Descriptions>
                  ) : null}
                </Card>

                <Row gutter={[16, 16]}>
                  <Col xs={24} lg={12}>
                    <Card
                      title={
                        <Space>
                          <LockOutlined />
                          <span>RBAC & Candidate Isolation Workbench</span>
                        </Space>
                      }
                    >
                      <Paragraph type="secondary">
                        Test RS256 authorization, role guards, and candidate BOLA isolation.
                      </Paragraph>
                      <Space wrap>
                        <Button
                          loading={probeBusy}
                          onClick={() => void runProbe('GET /api/v1/auth/me', '/api/v1/auth/me')}
                        >
                          Verify Token (/me)
                        </Button>
                        <Button
                          type="primary"
                          loading={probeBusy}
                          onClick={() =>
                            void runProbe(
                              'Candidate A Probe',
                              `/api/v1/candidates/${DEMO_CANDIDATE_A}/isolation-probe`,
                            )
                          }
                        >
                          Access Candidate A
                        </Button>
                        <Button
                          danger
                          loading={probeBusy}
                          onClick={() =>
                            void runProbe(
                              'Candidate B Probe (403 Isolation)',
                              `/api/v1/candidates/${DEMO_CANDIDATE_B}/isolation-probe`,
                            )
                          }
                        >
                          Access Candidate B
                        </Button>
                        <Button
                          loading={probeBusy}
                          onClick={() =>
                            void runProbe('Admin System Status', '/api/v1/admin/system-status')
                          }
                        >
                          Call Admin Endpoint
                        </Button>
                        <Button
                          loading={probeBusy}
                          onClick={() =>
                            void runProbe('Unauthenticated (401)', '/api/v1/auth/me', '')
                          }
                        >
                          Test 401
                        </Button>
                      </Space>
                    </Card>
                  </Col>

                  <Col xs={24} lg={12}>
                    <Card
                      title="Live Gateway Response Inspector"
                      extra={
                        probeOutput ? (
                          <Tag color={probeOutput.status < 300 ? 'success' : 'error'}>
                            HTTP {probeOutput.status}
                          </Tag>
                        ) : null
                      }
                    >
                      {probeOutput ? (
                        <>
                          <Text strong>{probeOutput.title}</Text>
                          <pre
                            style={{
                              marginTop: 12,
                              padding: 12,
                              background: '#0f172a',
                              color: '#e2e8f0',
                              borderRadius: 6,
                              overflowX: 'auto',
                              maxHeight: 260,
                            }}
                          >
                            {JSON.stringify(probeOutput.body, null, 2)}
                          </pre>
                        </>
                      ) : (
                        <Text type="secondary">Run any probe to inspect the response.</Text>
                      )}
                    </Card>
                  </Col>
                </Row>
              </Space>
            ) : null}
          </Suspense>
        </Content>
      </Layout>
    </Layout>
  );
}
