import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  Descriptions,
  Input,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  FilePdfOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text } = Typography;

interface AdmitCardStats {
  allocatedProjections: number;
  validCards: number;
  invalidCards: number;
  suspendedCards: number;
  totalDownloads: number;
}

interface AdmitCardJobRow {
  id: string;
  job_mode: string;
  priority: number;
  status: string;
  total_cards: number;
  last_processed_index: number;
  generated_count: number;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
}

interface AdmitCardRow {
  id: string;
  card_number: string;
  card_version: number;
  status: string;
  invalidation_reason: string | null;
  allocation_version: number;
  photo_version: number;
  download_count: number;
  application_number: string | null;
  full_name: string | null;
  centre_code: string | null;
  seat_number: number | null;
}

interface QrVerifyResult {
  valid: boolean;
  authoritativeSource: string;
  status: string;
  cardNumber: string;
  cardVersion: number;
  applicationNumber: string | null;
  candidateName: string | null;
  centreCode: string | null;
  seatNumber: number | null;
  photoVersion: number;
  allocationVersion: number;
  invalidationReason: string | null;
}

export function AdmitCardOpsPanel({ session }: { session: AuthSession | null }) {
  const { message } = App.useApp();
  const [stats, setStats] = useState<AdmitCardStats>({
    allocatedProjections: 0,
    validCards: 0,
    invalidCards: 0,
    suspendedCards: 0,
    totalDownloads: 0,
  });
  const [jobs, setJobs] = useState<AdmitCardJobRow[]>([]);
  const [cards, setCards] = useState<AdmitCardRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [qrInput, setQrInput] = useState('');
  const [qrResult, setQrResult] = useState<QrVerifyResult | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);

  const canManage = session && ['SUPER_ADMIN', 'EXAM_ADMIN'].includes(session.claims.role);
  const canView =
    session &&
    ['SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER', 'SCANNING_OPERATOR'].includes(
      session.claims.role,
    );

  const loadOverview = useCallback(async () => {
    if (
      !session ||
      !['SUPER_ADMIN', 'EXAM_ADMIN', 'HELPDESK_OFFICER'].includes(session.claims.role)
    ) {
      return;
    }
    setLoading(true);
    try {
      const data = await apiRequest<{
        stats: AdmitCardStats;
        jobs: AdmitCardJobRow[];
        recentCards: AdmitCardRow[];
      }>('/api/v1/admin/admit-cards/overview', { token: session.accessToken });
      setStats(data.stats);
      setJobs(data.jobs);
      setCards(data.recentCards);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to load admit card overview.',
      });
    } finally {
      setLoading(false);
    }
  }, [session]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleBulkQueue = async () => {
    if (!session) return;
    setLoading(true);
    setNotice(null);
    try {
      const json = await apiRequest<{ jobId: string; totalCards: number }>(
        '/api/v1/admin/admit-cards/jobs/bulk',
        { method: 'POST', token: session.accessToken },
      );
      setNotice({
        type: 'success',
        text: `Queued BULK_INITIAL job ${json.jobId} for ${json.totalCards} cards.`,
      });
      void message.success(`Queued ${json.totalCards} admit cards`);
      await loadOverview();
      window.setTimeout(() => void loadOverview(), 1200);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to queue job',
      });
      void message.error('Could not queue admit card generation');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyQr = async () => {
    if (!session || !qrInput.trim()) return;
    setQrResult(null);
    setQrError(null);
    try {
      const json = await apiRequest<QrVerifyResult>('/api/v1/admit-cards/verify', {
        method: 'POST',
        token: session.accessToken,
        body: { qrToken: qrInput.trim() },
      });
      setQrResult(json);
    } catch (err) {
      setQrError(
        err instanceof ApiError ? `${err.code}: ${err.message}` : 'QR verification failed.',
      );
    }
  };

  if (!canView) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Exam Admin / Helpdesk / Scanning Role Required"
        description="Switch Dev Role in the header to EXAM_ADMIN, SUPER_ADMIN, HELPDESK_OFFICER, or SCANNING_OPERATOR."
      />
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {notice ? (
        <Alert
          type={notice.type}
          showIcon
          closable
          onClose={() => setNotice(null)}
          message={notice.text}
        />
      ) : null}

      {session?.claims.role === 'SCANNING_OPERATOR' ? (
        <Alert
          type="info"
          showIcon
          message="QR Verification Access Only"
          description="Your role (SCANNING_OPERATOR) can verify admit-card QR tokens below. Aggregate card metrics require EXAM_ADMIN, SUPER_ADMIN, or HELPDESK_OFFICER."
        />
      ) : null}

      <Row gutter={[16, 16]}>
        <Col xs={24} md={5}>
          <Card size="small">
            <Statistic title="Allocated Candidates" value={stats.allocatedProjections} />
          </Card>
        </Col>
        <Col xs={24} md={5}>
          <Card size="small">
            <Statistic
              title="Valid Cards"
              value={stats.validCards}
              valueStyle={{ color: '#15803d' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={5}>
          <Card size="small">
            <Statistic title="Invalid / Replaced" value={stats.invalidCards} />
          </Card>
        </Col>
        <Col xs={24} md={4}>
          <Card size="small">
            <Statistic
              title="Suspended"
              value={stats.suspendedCards}
              valueStyle={{ color: stats.suspendedCards > 0 ? '#b91c1c' : undefined }}
            />
          </Card>
        </Col>
        <Col xs={24} md={5}>
          <Card size="small">
            <Statistic title="Total PDF Downloads" value={stats.totalDownloads} />
          </Card>
        </Col>
      </Row>

      {canManage ? (
        <Card
          title={
            <Space>
              <FilePdfOutlined />
              <span>Admit Card Generation Control (MinIO + Priority Queues)</span>
            </Space>
          }
          extra={
            <Space>
              <Button
                icon={<ReloadOutlined />}
                loading={loading}
                onClick={() => void loadOverview()}
              >
                Refresh
              </Button>
              <Button type="primary" loading={loading} onClick={() => void handleBulkQueue()}>
                Generate Pending Admit Cards
              </Button>
            </Space>
          }
        >
          <Text type="secondary">
            Queues a BULK_INITIAL job onto RabbitMQ <code>admit-card.bulk.q</code>. Photo updates
            automatically emit priority 10 jobs onto <code>admit-card.urgent.q</code> and replace
            only that candidate&apos;s card.
          </Text>
        </Card>
      ) : null}

      <Card
        title={
          <Space>
            <QrcodeOutlined />
            <span>Authoritative QR Code Verification (PostgreSQL Source of Truth)</span>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              placeholder="Paste signed QR token (v1.<cardId>.<appId>.<ver>.<jti>.<sig>)"
              value={qrInput}
              onChange={(e) => setQrInput(e.target.value)}
            />
            <Button
              type="primary"
              icon={<SafetyCertificateOutlined />}
              onClick={() => void handleVerifyQr()}
            >
              Verify QR
            </Button>
          </Space.Compact>
          {qrError ? <Alert type="error" showIcon message={qrError} /> : null}
          {qrResult ? (
            <Alert
              type={qrResult.valid ? 'success' : 'error'}
              showIcon
              message={
                qrResult.valid
                  ? `VALID ADMIT CARD (${qrResult.cardNumber})`
                  : `REJECTED — ${qrResult.status} (${qrResult.invalidationReason ?? 'SUPERSEDED'})`
              }
              description={
                <Descriptions size="small" column={3} style={{ marginTop: 8 }}>
                  <Descriptions.Item label="Source">
                    <Tag color="blue">{qrResult.authoritativeSource}</Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="App No">{qrResult.applicationNumber}</Descriptions.Item>
                  <Descriptions.Item label="Centre / Seat">
                    {qrResult.centreCode} / Seat {qrResult.seatNumber}
                  </Descriptions.Item>
                  <Descriptions.Item label="Card Version">
                    v{qrResult.cardVersion}
                  </Descriptions.Item>
                  <Descriptions.Item label="Photo Version">
                    v{qrResult.photoVersion}
                  </Descriptions.Item>
                  <Descriptions.Item label="Alloc Version">
                    v{qrResult.allocationVersion}
                  </Descriptions.Item>
                </Descriptions>
              }
            />
          ) : null}
        </Space>
      </Card>

      <Card title="Generation Jobs (Priority 10 = Urgent Photo / Reallocation)">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={jobs}
          columns={[
            { title: 'Mode', dataIndex: 'job_mode' },
            {
              title: 'Priority',
              dataIndex: 'priority',
              render: (p: number) => (
                <Tag color={p >= 10 ? 'volcano' : 'default'}>{p >= 10 ? `URGENT (${p})` : p}</Tag>
              ),
            },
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
              render: (_: unknown, r: AdmitCardJobRow) => `${r.generated_count} / ${r.total_cards}`,
            },
            {
              title: 'Error',
              dataIndex: 'error_message',
              render: (e: string | null) => (e ? <Text type="danger">{e}</Text> : '—'),
            },
          ]}
        />
      </Card>

      <Card title="Recent Admit Cards">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 8 }}
          dataSource={cards}
          columns={[
            { title: 'Card No', dataIndex: 'card_number' },
            { title: 'App No', dataIndex: 'application_number' },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => (
                <Tag color={st === 'VALID' ? 'success' : st === 'INVALID' ? 'red' : 'orange'}>
                  {st}
                </Tag>
              ),
            },
            { title: 'Ver', dataIndex: 'card_version', render: (v: number) => `v${v}` },
            { title: 'Photo', dataIndex: 'photo_version', render: (v: number) => `v${v}` },
            {
              title: 'Reason',
              dataIndex: 'invalidation_reason',
              render: (r: string | null) => r ?? '—',
            },
            { title: 'Downloads', dataIndex: 'download_count' },
          ]}
        />
      </Card>
    </Space>
  );
}
