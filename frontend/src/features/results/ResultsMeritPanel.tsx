import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Card, Col, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import { ReloadOutlined, TrophyOutlined } from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type { AuthSession } from '../../types';

const { Text } = Typography;

interface RevisionRow {
  id: string;
  revision_number: number;
  normalisation_ver: number;
  status: string;
  total_candidates: number;
  merit_hash: string | null;
  published_at: string | null;
}

interface GateRow {
  shift_code: string;
  state: string;
  finalized_at: string | null;
}

interface MeritRow {
  rank: number;
  application_no: string;
  shift_code: string;
  raw_score: string;
  normalised_score: string;
  department_code: string;
}

export function ResultsMeritPanel({ session }: { session: AuthSession | null }) {
  const { message } = App.useApp();
  const [revisions, setRevisions] = useState<RevisionRow[]>([]);
  const [gates, setGates] = useState<GateRow[]>([]);
  const [merit, setMerit] = useState<MeritRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{
    type: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  const canAccess =
    session && ['SUPER_ADMIN', 'EXAM_ADMIN', 'EVALUATION_OFFICER'].includes(session.claims.role);

  const loadOverview = useCallback(async () => {
    if (!session || !canAccess) return;
    setLoading(true);
    try {
      const json = await apiRequest<{
        revisions: RevisionRow[];
        gates: GateRow[];
        latestMerit: MeritRow[];
      }>('/api/v1/admin/results/overview', { token: session.accessToken });
      setRevisions(json.revisions ?? []);
      setGates(json.gates ?? []);
      setMerit(json.latestMerit ?? []);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to load results overview.',
      });
    } finally {
      setLoading(false);
    }
  }, [canAccess, session]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const draftDemoRevision = async () => {
    if (!session) return;
    setLoading(true);
    setNotice(null);
    try {
      const json = await apiRequest<{ revisionNumber: number; meritHash: string }>(
        '/api/v1/admin/results/revisions',
        {
          method: 'POST',
          token: session.accessToken,
          body: {
            notes: 'Demo normalised merit revision (SHIFT-1 & SHIFT-2)',
            targetMean: 50,
            targetStd: 10,
            scores: [
              {
                applicationId: crypto.randomUUID(),
                candidateId: crypto.randomUUID(),
                applicationNumber: 'PH2026-DEMO-01',
                shiftCode: 'SHIFT-1',
                rawScore: 82.5,
                incorrectCount: 6,
                answerKeyVersion: 1,
                submittedAtIso: '2026-12-01T10:00:00.000Z',
                departmentCode: 'DEPT-01',
              },
              {
                applicationId: crypto.randomUUID(),
                candidateId: crypto.randomUUID(),
                applicationNumber: 'PH2026-DEMO-02',
                shiftCode: 'SHIFT-1',
                rawScore: 68.0,
                incorrectCount: 12,
                answerKeyVersion: 1,
                submittedAtIso: '2026-12-01T10:05:00.000Z',
                departmentCode: 'DEPT-02',
              },
              {
                applicationId: crypto.randomUUID(),
                candidateId: crypto.randomUUID(),
                applicationNumber: 'PH2026-DEMO-03',
                shiftCode: 'SHIFT-2',
                rawScore: 76.25,
                incorrectCount: 5,
                answerKeyVersion: 1,
                submittedAtIso: '2026-12-01T10:02:00.000Z',
                departmentCode: 'DEPT-01',
              },
            ],
          },
        },
      );
      setNotice({
        type: 'success',
        text: `Drafted Revision v${json.revisionNumber} — meritHash ${json.meritHash.slice(0, 16)}...`,
      });
      await loadOverview();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to create revision.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handlePublish = async (revisionId: string) => {
    if (!session) return;
    setLoading(true);
    try {
      const json = await apiRequest<{ revisionNumber: number }>(
        `/api/v1/admin/results/revisions/${revisionId}/publish`,
        {
          method: 'POST',
          token: session.accessToken,
          body: { requiredShifts: ['SHIFT-1', 'SHIFT-2'] },
        },
      );
      setNotice({ type: 'success', text: `Published Revision v${json.revisionNumber}!` });
      await loadOverview();
    } catch (err) {
      setNotice({
        type: 'warning',
        text:
          err instanceof ApiError ? `${err.code}: ${err.message}` : 'Failed to publish revision.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleRebuild = async (revisionId: string) => {
    if (!session) return;
    setLoading(true);
    try {
      const json = await apiRequest<{ exactMatch: boolean; rebuiltMeritHash: string }>(
        `/api/v1/admin/results/revisions/${revisionId}/rebuild-merit`,
        { method: 'POST', token: session.accessToken },
      );
      if (json.exactMatch) {
        void message.success('Merit list deleted & rebuilt with IDENTICAL SHA-256 hash!');
      }
      setNotice({
        type: json.exactMatch ? 'success' : 'error',
        text: `Rebuild check: exactMatch=${String(json.exactMatch)} (${json.rebuiltMeritHash.slice(0, 16)}...)`,
      });
      await loadOverview();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to rebuild merit list.',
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
        message="Exam Admin / Evaluation Officer Role Required"
        description="Switch Dev Role to EXAM_ADMIN, SUPER_ADMIN, or EVALUATION_OFFICER."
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
        <Col xs={24} md={8}>
          <Card size="small">
            <Statistic title="Total Result Revisions" value={revisions.length} />
          </Card>
        </Col>
        <Col xs={24} md={8}>
          <Card size="small">
            <Statistic
              title="Reconciled Shift Gates"
              value={gates.filter((g) => g.state === 'RECONCILED_FINAL').length}
            />
          </Card>
        </Col>
        <Col xs={24} md={8}>
          <Card size="small">
            <Statistic title="Ranked Merit Entries" value={merit.length} />
          </Card>
        </Col>
      </Row>

      <Card
        title={
          <Space>
            <TrophyOutlined />
            <span>Result Service, Normalisation & Merit Rebuild (Independent Port 4004)</span>
          </Space>
        }
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadOverview()}>
              Refresh
            </Button>
            <Button type="primary" loading={loading} onClick={() => void draftDemoRevision()}>
              Draft Normalised Revision
            </Button>
          </Space>
        }
      >
        <Text type="secondary">
          Results stay strictly hidden until required shifts are <code>RECONCILED_FINAL</code> and{' '}
          <code>clock.now() &gt;= scheduledPublishAt</code>. Delete & Rebuild proves Scenario 18
          hash equivalence.
        </Text>
      </Card>

      <Card title="Result Revisions">
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={revisions}
          columns={[
            { title: 'Rev', dataIndex: 'revision_number', render: (v: number) => `v${v}` },
            {
              title: 'Status',
              dataIndex: 'status',
              render: (s: string) => (
                <Tag
                  color={s === 'PUBLISHED' ? 'success' : s === 'SUPERSEDED' ? 'default' : 'blue'}
                >
                  {s}
                </Tag>
              ),
            },
            { title: 'Candidates', dataIndex: 'total_candidates' },
            {
              title: 'Merit Hash',
              dataIndex: 'merit_hash',
              render: (h: string | null) => (h ? <Text code>{h.slice(0, 14)}...</Text> : '—'),
            },
            {
              title: 'Actions',
              render: (_: unknown, r: RevisionRow) => (
                <Space>
                  {r.status === 'DRAFT' ? (
                    <Button size="small" type="primary" onClick={() => void handlePublish(r.id)}>
                      Publish
                    </Button>
                  ) : null}
                  <Button size="small" onClick={() => void handleRebuild(r.id)}>
                    Delete & Rebuild Merit
                  </Button>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card title="Latest Merit List">
        <Table
          size="small"
          rowKey="application_no"
          pagination={{ pageSize: 10 }}
          dataSource={merit}
          columns={[
            {
              title: 'Rank',
              dataIndex: 'rank',
              render: (r: number) => <Tag color="gold">#{r}</Tag>,
            },
            { title: 'App No', dataIndex: 'application_no' },
            { title: 'Shift', dataIndex: 'shift_code' },
            { title: 'Raw Score', dataIndex: 'raw_score' },
            { title: 'Normalised Score', dataIndex: 'normalised_score' },
            { title: 'Dept', dataIndex: 'department_code' },
          ]}
        />
      </Card>
    </Space>
  );
}
