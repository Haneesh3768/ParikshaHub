import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  Descriptions,
  Input,
  InputNumber,
  Popconfirm,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  ClusterOutlined,
  ExclamationCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text, Paragraph } = Typography;

interface CentreRow {
  id: string;
  centre_code: string;
  name: string;
  district_code: string;
  is_active: boolean;
  status: string;
  cancelled_reason: string | null;
  total_capacity: number;
  accessible_capacity: number;
  allocated_general: number;
  allocated_accessible: number;
}

interface AllocationRunRow {
  id: string;
  run_mode: string;
  status: string;
  total_candidates: number;
  last_processed_index: number;
  snapshot_hash: string;
  output_result_hash: string | null;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
}

interface CapacityExceptionRow {
  id: string;
  centre_code: string;
  centre_name: string;
  affected_total: number;
  affected_accessible: number;
  available_total: number;
  available_accessible: number;
  shortfall_total: number;
  shortfall_accessible: number;
  resolution_status: string;
}

interface ExamAdminPanelProps {
  session: AuthSession | null;
}

export function ExamAdminPanel({ session }: ExamAdminPanelProps) {
  const { message } = App.useApp();
  const [centres, setCentres] = useState<CentreRow[]>([]);
  const [eligibleCount, setEligibleCount] = useState(0);
  const [runs, setRuns] = useState<AllocationRunRow[]>([]);
  const [exceptions, setExceptions] = useState<CapacityExceptionRow[]>([]);
  const [loading, setLoading] = useState(false);

  const [districtCount, setDistrictCount] = useState(6);
  const [centresPerDist, setCentresPerDist] = useState(2);
  const [totalCapPerSlot, setTotalCapPerSlot] = useState(50);
  const [accCapPerSlot, setAccCapPerSlot] = useState(5);
  const [seedCandCount, setSeedCandCount] = useState(120);
  const [cancelReason, setCancelReason] = useState('Local venue structural safety alert');
  const [lastAlert, setLastAlert] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const canManage = session && ['SUPER_ADMIN', 'EXAM_ADMIN'].includes(session.claims.role);
  const canView =
    session && ['SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'].includes(session.claims.role);

  const loadExamState = useCallback(async () => {
    if (!session || !canView) return;
    setLoading(true);
    try {
      const [cJson, rJson] = await Promise.all([
        apiRequest<{ centres: CentreRow[]; eligibleCount: number }>('/api/v1/admin/exam/centres', {
          token: session.accessToken,
        }),
        apiRequest<{ runs: AllocationRunRow[] }>('/api/v1/admin/exam/allocations/runs', {
          token: session.accessToken,
        }),
      ]);
      setCentres(cJson.centres ?? []);
      setEligibleCount(cJson.eligibleCount ?? 0);
      setRuns(rJson.runs ?? []);
      if (canManage) {
        const eJson = await apiRequest<{ exceptions: CapacityExceptionRow[] }>(
          '/api/v1/admin/exam/exceptions',
          { token: session.accessToken },
        );
        setExceptions(eJson.exceptions ?? []);
      }
    } catch (err) {
      setLastAlert({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to load examination state.',
      });
    } finally {
      setLoading(false);
    }
  }, [canManage, canView, session]);

  useEffect(() => {
    void loadExamState();
  }, [loadExamState]);

  const callAdminPost = async (path: string, body: unknown, successLabel: string) => {
    if (!session) return;
    setLoading(true);
    setLastAlert(null);
    try {
      const json = await apiRequest<Record<string, unknown>>(path, {
        method: 'POST',
        token: session.accessToken,
        body,
      });
      setLastAlert({ type: 'success', text: `${successLabel} — ${JSON.stringify(json)}` });
      void message.success(successLabel);
      await loadExamState();
      window.setTimeout(() => void loadExamState(), 900);
    } catch (err) {
      if (err instanceof ApiError) {
        setLastAlert({
          type: 'error',
          text: `${err.code}: ${err.message} ${err.details ? JSON.stringify(err.details) : ''}`,
        });
        void message.error(err.code);
      } else {
        setLastAlert({ type: 'error', text: 'Operation failed due to a network error.' });
        void message.error('NETWORK_ERROR');
      }
    } finally {
      setLoading(false);
    }
  };

  if (!canView) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Exam Admin / Super Admin Role Required"
        description="Switch Dev Role in the header to EXAM_ADMIN or SUPER_ADMIN to configure exam centres, run deterministic allocation, and test centre cancellations."
      />
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {lastAlert ? (
        <Alert
          type={lastAlert.type}
          showIcon
          closable
          onClose={() => setLastAlert(null)}
          message={lastAlert.text}
        />
      ) : null}

      <Row gutter={[16, 16]}>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic title="Eligible Candidates" value={eligibleCount} />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Active Centres"
              value={centres.filter((c) => c.is_active).length}
              suffix={`/ ${centres.length}`}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Total Active Seats"
              value={centres.filter((c) => c.is_active).reduce((s, c) => s + c.total_capacity, 0)}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Open Capacity Exceptions"
              value={exceptions.filter((e) => e.resolution_status === 'OPEN').length}
              valueStyle={{
                color: exceptions.some((e) => e.resolution_status === 'OPEN')
                  ? '#b91c1c'
                  : '#15803d',
              }}
            />
          </Card>
        </Col>
      </Row>

      {canManage ? (
        <Card
          title={
            <Space>
              <ClusterOutlined />
              <span>Exam Network Setup & Deterministic Allocation Control</span>
            </Space>
          }
          extra={
            <Button
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => void loadExamState()}
            >
              Refresh
            </Button>
          }
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space wrap>
              <Text>Districts:</Text>
              <InputNumber
                min={1}
                max={30}
                value={districtCount}
                onChange={(v) => v && setDistrictCount(v)}
              />
              <Text>Centres/Dist:</Text>
              <InputNumber
                min={1}
                max={20}
                value={centresPerDist}
                onChange={(v) => v && setCentresPerDist(v)}
              />
              <Text>Cap/Slot:</Text>
              <InputNumber
                min={1}
                max={5000}
                value={totalCapPerSlot}
                onChange={(v) => v && setTotalCapPerSlot(v)}
              />
              <Text>Accessible/Slot:</Text>
              <InputNumber
                min={0}
                max={1000}
                value={accCapPerSlot}
                onChange={(v) => v !== null && setAccCapPerSlot(v)}
              />
              <Button
                loading={loading}
                onClick={() =>
                  void callAdminPost(
                    '/api/v1/admin/exam/seed-network',
                    {
                      districtCount,
                      centresPerDistrict: centresPerDist,
                      totalCapacityPerSlot: totalCapPerSlot,
                      accessibleCapacityPerSlot: accCapPerSlot,
                    },
                    'Exam network seeded',
                  )
                }
              >
                Seed Centres & Shifts
              </Button>
            </Space>

            <Space wrap>
              <Text>Synthetic Candidates:</Text>
              <InputNumber
                min={1}
                max={100000}
                value={seedCandCount}
                onChange={(v) => v && setSeedCandCount(v)}
              />
              <Button
                loading={loading}
                onClick={() =>
                  void callAdminPost(
                    '/api/v1/admin/exam/seed-candidates',
                    { count: seedCandCount, districtCount, accessibleRatio: 0.05 },
                    `Seeded ${seedCandCount} eligible candidates`,
                  )
                }
              >
                Seed Eligible Candidates
              </Button>
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                loading={loading}
                disabled={
                  centres.filter((c) => c.is_active).reduce((s, c) => s + c.total_capacity, 0) === 0
                }
                onClick={() =>
                  void callAdminPost(
                    '/api/v1/admin/exam/allocations/runs',
                    {},
                    'Deterministic Allocation Run Queued',
                  )
                }
              >
                Freeze Snapshot & Run Allocation
              </Button>
            </Space>
          </Space>
        </Card>
      ) : null}

      <Card title="Allocation Runs & Deterministic Output Hashes">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={runs}
          columns={[
            { title: 'Mode', dataIndex: 'run_mode' },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => (
                <Tag
                  color={st === 'COMPLETED' ? 'success' : st === 'FAILED' ? 'error' : 'processing'}
                >
                  {st}
                </Tag>
              ),
            },
            {
              title: 'Progress',
              render: (_: unknown, r: AllocationRunRow) =>
                `${r.last_processed_index} / ${r.total_candidates}`,
            },
            {
              title: 'Snapshot Hash',
              dataIndex: 'snapshot_hash',
              render: (h: string) => <Text code>{h.slice(0, 16)}...</Text>,
            },
            {
              title: 'Output Result Hash',
              dataIndex: 'output_result_hash',
              render: (h: string | null) => (h ? <Text code>{h.slice(0, 16)}...</Text> : '—'),
            },
            {
              title: 'Error',
              dataIndex: 'error_message',
              render: (err: string | null) => (err ? <Text type="danger">{err}</Text> : '—'),
            },
          ]}
        />
      </Card>

      <Card
        title="Centres & Capacity Utilization (Cancel Centre to Test Scenario 3)"
        extra={
          canManage ? (
            <Input
              style={{ width: 260 }}
              prefix={<StopOutlined />}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Cancellation reason"
            />
          ) : null
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 6 }}
          dataSource={centres}
          columns={[
            { title: 'Code', dataIndex: 'centre_code' },
            { title: 'District', dataIndex: 'district_code' },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => <Tag color={st === 'ACTIVE' ? 'success' : 'error'}>{st}</Tag>,
            },
            {
              title: 'Total Used / Cap',
              render: (_: unknown, r: CentreRow) =>
                `${r.allocated_general + r.allocated_accessible} / ${r.total_capacity}`,
            },
            {
              title: 'Accessible Used / Cap',
              render: (_: unknown, r: CentreRow) =>
                `${r.allocated_accessible} / ${r.accessible_capacity}`,
            },
            {
              title: 'Action',
              render: (_: unknown, r: CentreRow) =>
                canManage && r.is_active ? (
                  <Popconfirm
                    title={`Cancel ${r.centre_code}?`}
                    description="Runs feasibility check across remaining centres and reallocates or raises CAPACITY_SHORTFALL_EXCEPTION."
                    onConfirm={() =>
                      void callAdminPost(
                        `/api/v1/admin/exam/centres/${r.id}/cancel`,
                        { reason: cancelReason },
                        `Cancelled ${r.centre_code}`,
                      )
                    }
                  >
                    <Button danger size="small">
                      Cancel Centre
                    </Button>
                  </Popconfirm>
                ) : (
                  <Text type="secondary">{r.cancelled_reason ?? 'Inactive'}</Text>
                ),
            },
          ]}
        />
      </Card>

      {exceptions.length > 0 ? (
        <Card
          title={
            <Space>
              <ExclamationCircleOutlined style={{ color: '#b91c1c' }} />
              <span>Capacity Shortfall Exceptions (Operational Halts)</span>
            </Space>
          }
        >
          <Paragraph type="secondary">
            When remaining compatible capacity cannot absorb a cancelled centre, affected seats are
            suspended rather than overbooked. Add relief capacity and retry reallocation.
          </Paragraph>
          <Table
            size="small"
            rowKey="id"
            pagination={false}
            dataSource={exceptions}
            columns={[
              { title: 'Cancelled Centre', dataIndex: 'centre_code' },
              {
                title: 'Affected (Access)',
                render: (_: unknown, e: CapacityExceptionRow) =>
                  `${e.affected_total} (${e.affected_accessible} acc)`,
              },
              {
                title: 'Shortfall (Access)',
                render: (_: unknown, e: CapacityExceptionRow) =>
                  `${e.shortfall_total} (${e.shortfall_accessible} acc)`,
              },
              {
                title: 'Status',
                dataIndex: 'resolution_status',
                render: (s: string) => <Tag color={s === 'OPEN' ? 'error' : 'success'}>{s}</Tag>,
              },
              {
                title: 'Remediation',
                render: (_: unknown, e: CapacityExceptionRow) =>
                  canManage && e.resolution_status === 'OPEN' ? (
                    <Space>
                      <Button
                        size="small"
                        icon={<PlusOutlined />}
                        onClick={() =>
                          void callAdminPost(
                            '/api/v1/admin/exam/centres',
                            {
                              centreCode: `CTR-RELIEF-${e.id.slice(0, 6).toUpperCase()}`,
                              name: 'Emergency Relief Exam Centre',
                              districtCode: 'DIST-01',
                              address: 'Relief Sector',
                              totalCapacityPerSlot: Math.max(100, e.affected_total),
                              accessibleCapacityPerSlot: Math.max(20, e.affected_accessible),
                            },
                            'Added Relief Centre',
                          )
                        }
                      >
                        Add Relief Centre
                      </Button>
                      <Button
                        type="primary"
                        size="small"
                        onClick={() =>
                          void callAdminPost(
                            `/api/v1/admin/exam/exceptions/${e.id}/retry-reallocation`,
                            {},
                            'Queued Reallocation After Relief',
                          )
                        }
                      >
                        Retry Reallocation
                      </Button>
                    </Space>
                  ) : (
                    <Descriptions size="small" column={1}>
                      <Descriptions.Item label="Resolved">Yes</Descriptions.Item>
                    </Descriptions>
                  ),
              },
            ]}
          />
        </Card>
      ) : null}
    </Space>
  );
}
