import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import { ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text } = Typography;

interface CapacityPlan {
  smsOnlySingleProviderMinutes: number;
  smsPoolRatePerSec: number;
  combinedRatePerSec: number;
  projectedMinutes: number;
  meetsSla: boolean;
  recommendedSmsProviders: number;
}

interface DeptWebhookRow {
  revision_number: number;
  department_code: string;
  status: string;
  attempt_count: number;
  last_http_status: number | null;
  last_error: string | null;
}

export function NotificationsDeptsPanel({ session }: { session: AuthSession | null }) {
  const [stats, setStats] = useState<Array<{ channel: string; state: string; count: number }>>([]);
  const [depts, setDepts] = useState<DeptWebhookRow[]>([]);
  const [plan, setPlan] = useState<CapacityPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const canAccess = session && ['SUPER_ADMIN', 'EXAM_ADMIN'].includes(session.claims.role);

  const loadOverview = useCallback(async () => {
    if (!session || !canAccess) return;
    setLoading(true);
    try {
      const json = await apiRequest<{
        deliveryStats: typeof stats;
        departmentWebhooks: DeptWebhookRow[];
        capacityPlan: CapacityPlan;
      }>('/api/v1/admin/notifications/overview', { token: session.accessToken });
      setStats(json.deliveryStats ?? []);
      setDepts(json.departmentWebhooks ?? []);
      setPlan(json.capacityPlan);
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed to load notification overview.');
    } finally {
      setLoading(false);
    }
  }, [canAccess, session]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const simulateBurst = async () => {
    if (!session) return;
    setLoading(true);
    try {
      const json = await apiRequest<Record<string, unknown>>(
        '/api/v1/admin/notifications/simulate-burst',
        { method: 'POST', token: session.accessToken, body: { count: 50 } },
      );
      setNotice(`Dispatched 50 SMS burst: ${JSON.stringify(json)}`);
      await loadOverview();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed to dispatch SMS burst.');
    } finally {
      setLoading(false);
    }
  };

  const simulateDepts = async () => {
    if (!session) return;
    setLoading(true);
    try {
      await apiRequest('/api/v1/simulators/notification-sim/failures', {
        method: 'PUT',
        token: session.accessToken,
        body: { downDepartments: ['DEPT-07'] },
      });
      const json = await apiRequest<Record<string, unknown>>(
        '/api/v1/admin/notifications/simulate-departments',
        { method: 'POST', token: session.accessToken },
      );
      setNotice(`40-Department Revision v2 Webhooks (DEPT-07 down): ${JSON.stringify(json)}`);
      await loadOverview();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed to simulate department webhooks.');
    } finally {
      setLoading(false);
    }
  };

  if (!canAccess) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Exam Admin / Super Admin Role Required"
        description="Switch Dev Role to EXAM_ADMIN or SUPER_ADMIN."
      />
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {notice ? (
        <Alert type="info" showIcon closable onClose={() => setNotice(null)} message={notice} />
      ) : null}
      {plan ? (
        <Row gutter={[16, 16]}>
          <Col xs={24} md={6}>
            <Card size="small">
              <Statistic
                title="1 SMS Provider (100/s) for 900k"
                value={plan.smsOnlySingleProviderMinutes}
                suffix="min"
              />
            </Card>
          </Col>
          <Col xs={24} md={6}>
            <Card size="small">
              <Statistic
                title="Combined Sharded Rate"
                value={plan.combinedRatePerSec}
                suffix="msg/s"
              />
            </Card>
          </Col>
          <Col xs={24} md={6}>
            <Card size="small">
              <Statistic
                title="Projected Delivery Time"
                value={plan.projectedMinutes}
                suffix="min"
                valueStyle={{ color: plan.meetsSla ? '#15803d' : '#b91c1c' }}
              />
            </Card>
          </Col>
          <Col xs={24} md={6}>
            <Card size="small">
              <Statistic
                title="Recommended SMS Pool"
                value={plan.recommendedSmsProviders}
                suffix="providers"
              />
            </Card>
          </Col>
        </Row>
      ) : null}

      <Card
        title={
          <Space>
            <SettingOutlined />
            <span>Notification Delivery & 40-Department Integration Ops (Port 4005)</span>
          </Space>
        }
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadOverview()}>
              Refresh
            </Button>
            <Button onClick={() => void simulateBurst()}>Simulate 50 SMS + 2% Drop Fallback</Button>
            <Button type="primary" onClick={() => void simulateDepts()}>
              Send 40 Dept Webhooks (DEPT-07 Down)
            </Button>
          </Space>
        }
      >
        <Text type="secondary">
          Never resends SMS on the same channel once accepted/ambiguous. Missing DLRs enter{' '}
          <code>DLR_MISSING_UNCONFIRMED</code> and fall back cleanly to WhatsApp.
        </Text>
      </Card>

      <Card title="Channel Delivery State Machine Breakdown">
        <Table
          size="small"
          pagination={false}
          rowKey={(r) => `${r.channel}-${r.state}`}
          dataSource={stats}
          columns={[
            { title: 'Channel', dataIndex: 'channel' },
            { title: 'State', dataIndex: 'state', render: (s: string) => <Tag>{s}</Tag> },
            { title: 'Count', dataIndex: 'count' },
          ]}
        />
      </Card>

      <Card title="40 Recruiting Department Webhooks">
        <Table
          size="small"
          rowKey={(r) => `${r.revision_number}-${r.department_code}`}
          pagination={{ pageSize: 10 }}
          dataSource={depts}
          columns={[
            { title: 'Dept', dataIndex: 'department_code' },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => (
                <Tag color={st === 'DELIVERED' ? 'success' : 'error'}>{st}</Tag>
              ),
            },
            { title: 'Attempts', dataIndex: 'attempt_count' },
            { title: 'HTTP', dataIndex: 'last_http_status' },
            { title: 'Error', dataIndex: 'last_error', render: (e: string | null) => e ?? '—' },
          ]}
        />
      </Card>
    </Space>
  );
}
