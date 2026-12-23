import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  InputNumber,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  CheckCircleOutlined,
  CloudUploadOutlined,
  ExclamationCircleOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text } = Typography;

interface BatchRow {
  id: string;
  batch_code: string;
  centre_code: string;
  shift_code: string;
  expected_sheets: number;
  received_chunks: number;
  total_chunks: number;
  status: string;
}

interface ReviewRow {
  id: string;
  sheet_code: string;
  shift_code: string;
  reason: string;
  details: string;
  status: string;
}

interface ReconciliationRow {
  shift_code: string;
  allocated_count: number;
  present_count: number;
  absent_count: number;
  sheet_count: number;
  mismatch_count: number;
  state: string;
}

interface SheetRow {
  id: string;
  sheet_code: string;
  application_id: string;
  candidate_id: string;
  centre_code: string;
  shift_code: string;
  status: string;
  attendance_status: string;
}

// Tiny valid 1x1 PNG for browser-side manual simulation
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';

export function ScanningAttendancePanel({ session }: { session: AuthSession | null }) {
  const { message } = App.useApp();
  const [batches, setBatches] = useState<BatchRow[]>([]);
  const [reviews, setReviews] = useState<ReviewRow[]>([]);
  const [reconciliations, setReconciliations] = useState<ReconciliationRow[]>([]);
  const [sheets, setSheets] = useState<SheetRow[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [allocCount, setAllocCount] = useState(2);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{
    type: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  const canAccess =
    session &&
    ['SUPER_ADMIN', 'EXAM_ADMIN', 'SCANNING_OPERATOR', 'EVALUATION_OFFICER'].includes(
      session.claims.role,
    );

  const loadOverview = useCallback(async () => {
    if (!session || !canAccess) return;
    setLoading(true);
    try {
      const json = await apiRequest<{
        batches: BatchRow[];
        manualReviews: ReviewRow[];
        reconciliations: ReconciliationRow[];
        sheetStatusCounts: Record<string, number>;
        sheets?: SheetRow[];
      }>('/api/v1/admin/scanning/overview', { token: session.accessToken });
      setBatches(json.batches ?? []);
      setReviews(json.manualReviews ?? []);
      setReconciliations(json.reconciliations ?? []);
      setSheets(json.sheets ?? []);
      setCounts(json.sheetStatusCounts ?? {});
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to load scanning overview.',
      });
    } finally {
      setLoading(false);
    }
  }, [canAccess, session]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const runMixedDemoBatch = async () => {
    if (!session) return;
    setLoading(true);
    setNotice(null);
    const token = session.accessToken;
    try {
      const code = `BAT-DEMO-${Date.now().toString().slice(-5)}`;
      const bJson = await apiRequest<{ batch: { id: string } }>('/api/v1/admin/scanning/batches', {
        method: 'POST',
        token,
        body: {
          batchCode: code,
          centreCode: 'CTR-DIST-01-01',
          shiftCode: 'SHIFT-1',
          expectedSheets: 3,
          totalChunks: 2,
        },
      });
      const batchId = bJson.batch.id;

      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/chunks`, {
        method: 'POST',
        token,
        body: { chunkIndex: 0, dataBase64: btoa('chunk-zero') },
      });
      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/chunks`, {
        method: 'POST',
        token,
        body: { chunkIndex: 1, dataBase64: btoa('chunk-one') },
      });

      // 1 valid PNG, 1 unreadable low-confidence PNG, 1 corrupt byte payload
      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/sheets`, {
        method: 'POST',
        token,
        body: {
          sheetCode: `${code}-S1`,
          applicationId: crypto.randomUUID(),
          candidateId: crypto.randomUUID(),
          shiftCode: 'SHIFT-1',
          mimeType: 'image/png',
          imageBase64: TINY_PNG_B64,
          responsesJson: { '1': 'A', '2': 'B', '3': 'C' },
          omrConfidence: 0.99,
        },
      });
      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/sheets`, {
        method: 'POST',
        token,
        body: {
          sheetCode: `${code}-S2`,
          applicationId: crypto.randomUUID(),
          candidateId: crypto.randomUUID(),
          shiftCode: 'SHIFT-1',
          mimeType: 'image/png',
          imageBase64: btoa('readable-unreadable-png-placeholder-' + code),
          responsesJson: null,
          omrConfidence: 0.35,
        },
      });
      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/sheets`, {
        method: 'POST',
        token,
        body: {
          sheetCode: `${code}-S3`,
          applicationId: crypto.randomUUID(),
          candidateId: crypto.randomUUID(),
          shiftCode: 'SHIFT-1',
          mimeType: 'image/png',
          imageBase64: btoa('CORRUPT_HEADER_GARBAGE_' + code),
          responsesJson: { '1': 'A' },
          omrConfidence: 0.95,
        },
      });
      await apiRequest(`/api/v1/admin/scanning/batches/${batchId}/ingest`, {
        method: 'POST',
        token,
      });

      setNotice({
        type: 'success',
        text: `Uploaded mixed batch ${code} (1 valid, 1 unreadable, 1 corrupt). Click Refresh after ~1s to inspect isolation.`,
      });
      window.setTimeout(() => void loadOverview(), 1200);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Demo batch upload failed.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleResolveReview = async (reviewId: string) => {
    if (!session) return;
    try {
      await apiRequest(`/api/v1/admin/scanning/reviews/${reviewId}/resolve`, {
        method: 'POST',
        token: session.accessToken,
        body: {
          decision: 'ACCEPTED',
          resolutionNote: 'Manually verified bubble sheet in ops console',
          resolvedResponses: { '1': 'A', '2': 'C', '3': 'B' },
        },
      });
      void message.success('Manual review accepted & sheet ingested!');
      await loadOverview();
    } catch (err) {
      void message.error(
        err instanceof ApiError
          ? err.message
          : 'Could not resolve review (requires EXAM_ADMIN / EVALUATION_OFFICER)',
      );
    }
  };

  const handleReconcile = async () => {
    if (!session) return;
    try {
      const json = await apiRequest<{
        state: string;
        mismatchCount: number;
        reasons?: string[];
      }>('/api/v1/admin/scanning/reconcile/SHIFT-1', {
        method: 'POST',
        token: session.accessToken,
        body: { allocatedCount: allocCount },
      });
      setNotice({
        type: 'success',
        text: `SHIFT-1 Reconciliation: ${json.state} (mismatches=${json.mismatchCount}) ${(json.reasons ?? []).join(' | ')}`,
      });
      await loadOverview();
    } catch (err) {
      setNotice({
        type: 'warning',
        text: err instanceof ApiError ? `${err.code}: ${err.message}` : 'Reconciliation failed.',
      });
      await loadOverview();
    }
  };

  const handleMarkAttendance = async (sheet: SheetRow, status: 'PRESENT' | 'ABSENT') => {
    if (!session) return;
    try {
      await apiRequest('/api/v1/admin/scanning/attendance', {
        method: 'POST',
        token: session.accessToken,
        body: {
          applicationId: sheet.application_id,
          candidateId: sheet.candidate_id,
          centreCode: sheet.centre_code,
          shiftCode: sheet.shift_code,
          status,
          source: 'OPS_CONSOLE',
        },
      });
      void message.success(`${sheet.sheet_code} marked ${status}`);
      await loadOverview();
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Failed to record attendance.');
    }
  };

  if (!canAccess) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Scanning Operator / Exam Admin / Evaluation Officer Role Required"
        description="Switch Dev Role in the header to EXAM_ADMIN, SUPER_ADMIN, SCANNING_OPERATOR, or EVALUATION_OFFICER."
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

      <Row gutter={[16, 16]}>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Ingested Valid Sheets"
              value={counts.INGESTED ?? 0}
              valueStyle={{ color: '#15803d' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Corrupt Isolated"
              value={counts.CORRUPT_REVIEW ?? 0}
              valueStyle={{ color: '#b91c1c' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Unreadable Review"
              value={counts.UNREADABLE_REVIEW ?? 0}
              valueStyle={{ color: '#d97706' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic title="Flagged Absent" value={counts.FLAGGED_ABSENT ?? 0} />
          </Card>
        </Col>
      </Row>

      <Card
        title={
          <Space>
            <CloudUploadOutlined />
            <span>Scanning Batch Ops & 3-Way Attendance Reconciliation</span>
          </Space>
        }
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadOverview()}>
              Refresh
            </Button>
            <Button type="primary" loading={loading} onClick={() => void runMixedDemoBatch()}>
              Simulate Mixed Fault Batch
            </Button>
          </Space>
        }
      >
        <Space wrap>
          <Text>Allocated Count (SHIFT-1):</Text>
          <InputNumber
            min={0}
            value={allocCount}
            onChange={(v) => typeof v === 'number' && setAllocCount(v)}
          />
          <Button icon={<CheckCircleOutlined />} onClick={() => void handleReconcile()}>
            Run 3-Way Reconciliation Cutoff
          </Button>
        </Space>
      </Card>

      <Card title="Scanning Batches">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={batches}
          columns={[
            { title: 'Batch Code', dataIndex: 'batch_code' },
            { title: 'Shift', dataIndex: 'shift_code' },
            {
              title: 'Chunks',
              render: (_: unknown, b: BatchRow) => `${b.received_chunks} / ${b.total_chunks}`,
            },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => (
                <Tag
                  color={
                    st === 'COMPLETED'
                      ? 'success'
                      : st === 'COMPLETED_WITH_REVIEW'
                        ? 'warning'
                        : 'processing'
                  }
                >
                  {st}
                </Tag>
              ),
            },
          ]}
        />
      </Card>

      <Card
        title={
          <Space>
            <ExclamationCircleOutlined />
            <span>Manual Review Queue (Corrupt / Unreadable / Absent Mismatch)</span>
          </Space>
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 6 }}
          dataSource={reviews}
          columns={[
            { title: 'Sheet', dataIndex: 'sheet_code' },
            {
              title: 'Reason',
              dataIndex: 'reason',
              render: (r: string) => <Tag color="orange">{r}</Tag>,
            },
            { title: 'Details', dataIndex: 'details' },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => <Tag color={st === 'OPEN' ? 'red' : 'success'}>{st}</Tag>,
            },
            {
              title: 'Action',
              render: (_: unknown, r: ReviewRow) =>
                r.status === 'OPEN' ? (
                  <Button size="small" onClick={() => void handleResolveReview(r.id)}>
                    Accept (Manual Keying)
                  </Button>
                ) : null,
            },
          ]}
        />
      </Card>

      <Card title="Record Attendance (Marks PRESENT / ABSENT & Emits attendance.recorded)">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 6 }}
          dataSource={sheets}
          columns={[
            { title: 'Sheet', dataIndex: 'sheet_code' },
            { title: 'Shift', dataIndex: 'shift_code' },
            { title: 'Sheet Status', dataIndex: 'status', render: (s: string) => <Tag>{s}</Tag> },
            {
              title: 'Attendance',
              dataIndex: 'attendance_status',
              render: (a: string) => (
                <Tag color={a === 'PRESENT' ? 'success' : a === 'ABSENT' ? 'error' : 'default'}>
                  {a}
                </Tag>
              ),
            },
            {
              title: 'Mark',
              render: (_: unknown, row: SheetRow) => (
                <Space>
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => void handleMarkAttendance(row, 'PRESENT')}
                  >
                    Mark PRESENT
                  </Button>
                  <Button
                    size="small"
                    danger
                    onClick={() => void handleMarkAttendance(row, 'ABSENT')}
                  >
                    Mark ABSENT
                  </Button>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card title="Shift Attendance Reconciliations">
        <Table
          size="small"
          rowKey="shift_code"
          pagination={false}
          dataSource={reconciliations}
          columns={[
            { title: 'Shift', dataIndex: 'shift_code' },
            { title: 'Allocated', dataIndex: 'allocated_count' },
            { title: 'Present', dataIndex: 'present_count' },
            { title: 'Absent', dataIndex: 'absent_count' },
            { title: 'Sheets', dataIndex: 'sheet_count' },
            { title: 'Mismatches', dataIndex: 'mismatch_count' },
            {
              title: 'State',
              dataIndex: 'state',
              render: (st: string) => (
                <Tag color={st === 'RECONCILED_FINAL' ? 'success' : 'warning'}>{st}</Tag>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
