import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  InputNumber,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import { BugOutlined, ReloadOutlined } from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession, PaymentIntentData, SimulatorFailureConfig } from '../../types';

const { Text, Paragraph } = Typography;

interface FinanceSimulatorPanelProps {
  session: AuthSession | null;
}

export function FinanceSimulatorPanel({ session }: FinanceSimulatorPanelProps) {
  const { message } = App.useApp();
  const [applications, setApplications] = useState<Array<Record<string, unknown>>>([]);
  const [payments, setPayments] = useState<PaymentIntentData[]>([]);
  const [simFailures, setSimFailures] = useState<SimulatorFailureConfig | null>(null);
  const [loading, setLoading] = useState(false);

  const canViewApps =
    session &&
    ['SUPER_ADMIN', 'EXAM_ADMIN', 'FINANCE_ADMIN', 'HELPDESK_OFFICER'].includes(
      session.claims.role,
    );
  const canViewFinance = session && ['SUPER_ADMIN', 'FINANCE_ADMIN'].includes(session.claims.role);

  const loadData = useCallback(async () => {
    if (!session) return;
    setLoading(true);
    try {
      if (canViewApps) {
        const json = await apiRequest<{ applications: Array<Record<string, unknown>> }>(
          '/api/v1/admin/applications?limit=25',
          { token: session.accessToken },
        );
        setApplications(json.applications ?? []);
      }
      if (canViewFinance) {
        const [payJson, simJson] = await Promise.all([
          apiRequest<{ payments: PaymentIntentData[] }>('/api/v1/admin/payments?limit=25', {
            token: session.accessToken,
          }),
          apiRequest<SimulatorFailureConfig>('/api/v1/simulators/payment-gateway/failures', {
            token: session.accessToken,
          }),
        ]);
        setPayments(payJson.payments ?? []);
        setSimFailures(simJson);
      }
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Failed to load operations data.');
    } finally {
      setLoading(false);
    }
  }, [canViewApps, canViewFinance, message, session]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const updateSimulator = async (patch: Partial<SimulatorFailureConfig>) => {
    if (!session) return;
    try {
      const next = await apiRequest<SimulatorFailureConfig>(
        '/api/v1/simulators/payment-gateway/failures',
        { method: 'PUT', token: session.accessToken, body: patch },
      );
      setSimFailures(next);
      void message.success('Updated Payment Gateway Simulator failure profile');
    } catch (err) {
      void message.error(
        err instanceof ApiError ? err.message : 'Failed to update simulator config.',
      );
    }
  };

  if (!canViewApps) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Admin / Finance / Exam Role Required"
        description="Switch Dev Role in the header to SUPER_ADMIN or FINANCE_ADMIN to inspect payment ledgers and control Payment Gateway Simulator failures."
      />
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {canViewFinance && simFailures ? (
        <Card
          title={
            <Space>
              <BugOutlined />
              <span>Scenario 1 Simulator Control Plane (Payment Gateway Fault Injection)</span>
            </Space>
          }
          extra={
            <Space>
              <Button
                onClick={() =>
                  void updateSimulator({
                    outage: false,
                    simulateOrderTimeout: true,
                    duplicateCallbackCount: 2,
                    delayedCallbackMs: 1200,
                    sendLateReversedFailure: true,
                    forceOutcome: 'SUCCEEDED',
                  })
                }
              >
                Load Scenario 1 Preset
              </Button>
              <Button
                onClick={() => {
                  void (async () => {
                    if (!session) return;
                    try {
                      await apiRequest('/api/v1/simulators/payment-gateway/failures/reset', {
                        method: 'POST',
                        token: session.accessToken,
                      });
                      void message.success('Simulator reset to normal mode.');
                      await loadData();
                    } catch (err) {
                      void message.error(
                        err instanceof ApiError
                          ? err.message
                          : 'Unable to reach simulator reset endpoint.',
                      );
                    }
                  })();
                }}
              >
                Reset Normal
              </Button>
            </Space>
          }
        >
          <Paragraph type="secondary">
            Inject timeouts, duplicate concurrent callbacks, delayed callbacks, or gateway outages
            to prove zero double charges in real time.
          </Paragraph>
          <Row gutter={[16, 12]}>
            <Col xs={12} md={6}>
              <Space>
                <Switch
                  checked={simFailures.simulateOrderTimeout}
                  onChange={(v) => void updateSimulator({ simulateOrderTimeout: v })}
                />
                <Text>Order 504 Timeout</Text>
              </Space>
            </Col>
            <Col xs={12} md={6}>
              <Space>
                <Switch
                  checked={simFailures.outage}
                  onChange={(v) => void updateSimulator({ outage: v })}
                />
                <Text>503 Outage</Text>
              </Space>
            </Col>
            <Col xs={12} md={6}>
              <Space>
                <Switch
                  checked={simFailures.sendLateReversedFailure}
                  onChange={(v) => void updateSimulator({ sendLateReversedFailure: v })}
                />
                <Text>Late Reversed FAIL</Text>
              </Space>
            </Col>
            <Col xs={12} md={6}>
              <Space>
                <Text>Outcome:</Text>
                <Select
                  size="small"
                  value={simFailures.forceOutcome}
                  onChange={(v) => void updateSimulator({ forceOutcome: v })}
                  options={[
                    { label: 'SUCCEEDED', value: 'SUCCEEDED' },
                    { label: 'FAILED', value: 'FAILED' },
                  ]}
                />
              </Space>
            </Col>
            <Col xs={12} md={8}>
              <Space>
                <Text>Duplicate Callbacks:</Text>
                <InputNumber
                  min={0}
                  max={10}
                  value={simFailures.duplicateCallbackCount}
                  onChange={(v) =>
                    typeof v === 'number' && void updateSimulator({ duplicateCallbackCount: v })
                  }
                />
              </Space>
            </Col>
            <Col xs={12} md={8}>
              <Space>
                <Text>Delayed Callback (ms):</Text>
                <InputNumber
                  min={0}
                  max={60000}
                  step={200}
                  value={simFailures.delayedCallbackMs}
                  onChange={(v) =>
                    typeof v === 'number' && void updateSimulator({ delayedCallbackMs: v })
                  }
                />
              </Space>
            </Col>
          </Row>
        </Card>
      ) : null}

      <Card
        title="Applications Monitor"
        extra={
          <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadData()}>
            Refresh
          </Button>
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={applications}
          columns={[
            { title: 'App #', dataIndex: 'applicationNumber' },
            {
              title: 'Email',
              render: (_: unknown, row: Record<string, unknown>) =>
                (row.candidate as { email?: string } | undefined)?.email ?? '—',
            },
            {
              title: 'Fee',
              dataIndex: 'calculatedFeePaise',
              render: (p: number) => `₹${(p / 100).toFixed(2)}`,
            },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (s: string) => (
                <Tag color={s === 'PAYMENT_CONFIRMED' ? 'success' : 'processing'}>{s}</Tag>
              ),
            },
          ]}
        />
      </Card>

      {canViewFinance ? (
        <Card title="Payment Ledger & Transaction Audit Trail">
          <Table
            size="small"
            rowKey="id"
            pagination={{ pageSize: 5 }}
            dataSource={payments}
            columns={[
              { title: 'Intent ID', dataIndex: 'id', ellipsis: true },
              { title: 'Application ID', dataIndex: 'applicationId', ellipsis: true },
              {
                title: 'Amount',
                dataIndex: 'amountPaise',
                render: (p: number) => `₹${(p / 100).toFixed(2)}`,
              },
              {
                title: 'Status',
                dataIndex: 'status',
                render: (s: string) => (
                  <Tag color={s === 'SUCCEEDED' ? 'success' : s === 'FAILED' ? 'error' : 'gold'}>
                    {s}
                  </Tag>
                ),
              },
              {
                title: 'Transactions Recorded',
                render: (_: unknown, row: PaymentIntentData) =>
                  row.transactions.map((t) => t.eventType).join(' → '),
              },
            ]}
          />
        </Card>
      ) : null}
    </Space>
  );
}
