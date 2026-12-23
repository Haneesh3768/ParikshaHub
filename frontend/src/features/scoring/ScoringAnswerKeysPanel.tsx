import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import { CalculatorOutlined, ReloadOutlined } from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text } = Typography;

interface AnswerKeyRow {
  id: string;
  shift_code: string;
  version: number;
  key_type: string;
  question_count: number;
  notes: string | null;
}

interface ScoringJobRow {
  id: string;
  shift_code: string;
  answer_key_version: number;
  scoring_version: number;
  job_mode: string;
  status: string;
  processed_count: number;
  total_sheets: number;
  flagged_absent_count: number;
  output_hash: string | null;
}

export function ScoringAnswerKeysPanel({ session }: { session: AuthSession | null }) {
  const [keys, setKeys] = useState<AnswerKeyRow[]>([]);
  const [jobs, setJobs] = useState<ScoringJobRow[]>([]);
  const [objCounts, setObjCounts] = useState<Record<string, number>>({});
  const [scoreCounts, setScoreCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const canAccess =
    session && ['SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'].includes(session.claims.role);

  const loadOverview = useCallback(async () => {
    if (!session || !canAccess) return;
    setLoading(true);
    try {
      const json = await apiRequest<{
        answerKeys: AnswerKeyRow[];
        jobs: ScoringJobRow[];
        objectionCounts: Record<string, number>;
        activeScoreCounts: Record<string, number>;
      }>('/api/v1/admin/scoring/overview', { token: session.accessToken });
      setKeys(json.answerKeys ?? []);
      setJobs(json.jobs ?? []);
      setObjCounts(json.objectionCounts ?? {});
      setScoreCounts(json.activeScoreCounts ?? {});
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to load scoring overview.',
      });
    } finally {
      setLoading(false);
    }
  }, [canAccess, session]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const publishKeyAndScore = async (keyType: 'PROVISIONAL' | 'REVISED') => {
    if (!session) return;
    setLoading(true);
    setNotice(null);
    try {
      const entries = Array.from({ length: 10 }, (_, idx) => {
        const q = idx + 1;
        if (keyType === 'REVISED' && q === 4) {
          return { questionNumber: q, correctOption: null, isDropped: true };
        }
        const opt = keyType === 'REVISED' && q <= 3 ? 'B' : 'A';
        return { questionNumber: q, correctOption: opt, isDropped: false };
      });
      const kJson = await apiRequest<{ id: string; version: number }>(
        '/api/v1/admin/scoring/answer-keys',
        {
          method: 'POST',
          token: session.accessToken,
          body: {
            shiftCode: 'SHIFT-1',
            keyType,
            entries,
            notes:
              keyType === 'REVISED'
                ? 'Changed Q1-Q3 to B and dropped Q4 (+1 all candidates)'
                : 'Initial provisional answer key (+1 / -0.25 / 0 / +1 dropped)',
          },
        },
      );
      try {
        const jJson = await apiRequest<{ jobId: string; totalSheets: number }>(
          '/api/v1/admin/scoring/jobs',
          {
            method: 'POST',
            token: session.accessToken,
            body: {
              shiftCode: 'SHIFT-1',
              answerKeyId: kJson.id,
              jobMode: keyType === 'REVISED' ? 'RESCORE_REVISED_KEY' : 'INITIAL',
            },
          },
        );
        setNotice({
          type: 'success',
          text: `Published ${keyType} Key v${kJson.version} & queued job ${jJson.jobId} (${jJson.totalSheets} sheets)`,
        });
      } catch (jobErr) {
        setNotice({
          type: 'error',
          text: `Published key v${kJson.version}, job skipped: ${jobErr instanceof ApiError ? jobErr.message : 'no sheets yet'}`,
        });
      }
      window.setTimeout(() => void loadOverview(), 1000);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to publish key.',
      });
    } finally {
      setLoading(false);
    }
  };

  if (!canAccess) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Evaluation Officer / Exam Admin Role Required"
        description="Switch Dev Role in the header to EVALUATION_OFFICER, EXAM_ADMIN, or SUPER_ADMIN."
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
              title="Scored (Active)"
              value={scoreCounts.SCORED ?? 0}
              valueStyle={{ color: '#15803d' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic
              title="Flagged Absent"
              value={scoreCounts.FLAGGED_ABSENT ?? 0}
              valueStyle={{ color: '#b91c1c' }}
            />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic title="Objections Upheld" value={objCounts.UPHELD ?? 0} />
          </Card>
        </Col>
        <Col xs={24} md={6}>
          <Card size="small">
            <Statistic title="Objections Submitted" value={objCounts.SUBMITTED ?? 0} />
          </Card>
        </Col>
      </Row>

      <Card
        title={
          <Space>
            <CalculatorOutlined />
            <span>Scoring & Answer Key Control (+1 / -0.25 / 0 / +1 Dropped)</span>
          </Space>
        }
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadOverview()}>
              Refresh
            </Button>
            <Button onClick={() => void publishKeyAndScore('PROVISIONAL')}>
              Publish Provisional Key & Score
            </Button>
            <Button type="primary" onClick={() => void publishKeyAndScore('REVISED')}>
              Publish Revised Key & Re-Score
            </Button>
          </Space>
        }
      >
        <Text type="secondary">
          Revised keys preserve old scores in history, re-score all affected sheets using integer
          quarter-points, and mark upheld objection refunds exact-once via outbox.
        </Text>
      </Card>

      <Card title="Answer Key Versions">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={keys}
          columns={[
            { title: 'Shift', dataIndex: 'shift_code' },
            { title: 'Ver', dataIndex: 'version', render: (v: number) => `v${v}` },
            {
              title: 'Type',
              dataIndex: 'key_type',
              render: (t: string) => <Tag color={t === 'REVISED' ? 'volcano' : 'blue'}>{t}</Tag>,
            },
            { title: 'Questions', dataIndex: 'question_count' },
            { title: 'Notes', dataIndex: 'notes' },
          ]}
        />
      </Card>

      <Card title="Scoring & Re-Scoring Jobs">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 5 }}
          dataSource={jobs}
          columns={[
            { title: 'Shift', dataIndex: 'shift_code' },
            { title: 'Mode', dataIndex: 'job_mode' },
            { title: 'Key Ver', dataIndex: 'answer_key_version', render: (v: number) => `v${v}` },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (st: string) => (
                <Tag color={st === 'COMPLETED' ? 'success' : 'processing'}>{st}</Tag>
              ),
            },
            {
              title: 'Progress',
              render: (_: unknown, r: ScoringJobRow) => `${r.processed_count} / ${r.total_sheets}`,
            },
            { title: 'Absent Flagged', dataIndex: 'flagged_absent_count' },
            {
              title: 'Merkle Hash',
              dataIndex: 'output_hash',
              render: (h: string | null) => (h ? <Text code>{h.slice(0, 14)}...</Text> : '—'),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
