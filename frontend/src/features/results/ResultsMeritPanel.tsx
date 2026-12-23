import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import { ReloadOutlined, TrophyOutlined } from '@ant-design/icons';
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
      const res = await fetch('/api/v1/admin/results/overview', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      });
      if (res.ok) {
        const json = (await res.json()) as {
          revisions: RevisionRow[];
          gates: GateRow[];
          latestMerit: MeritRow[];
        };
        setRevisions(json.revisions ?? []);
        setGates(json.gates ?? []);
        setMerit(json.latestMerit ?? []);
      }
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
    const res = await fetch('/api/v1/admin/results/revisions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({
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
      }),
    });
    const json = await res.json();
    setNotice({
      type: res.ok ? 'success' : 'error',
      text: res.ok
        ? `Drafted Revision v${json.revisionNumber} — meritHash ${String(json.meritHash).slice(0, 16)}...`
        : (json.error?.message ?? 'Failed to create revision'),
    });
    setLoading(false);
    await loadOverview();
  };

  const handlePublish = async (revisionId: string) => {
    if (!session) return;
    const res = await fetch(`/api/v1/admin/results/revisions/${revisionId}/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({ requiredShifts: ['SHIFT-1'] }),
    });
    const json = await res.json();
    setNotice({
      type: res.ok ? 'success' : 'warning',
      text: res.ok
        ? `Published Revision v${json.revisionNumber}!`
        : `${json.error?.code}: ${json.error?.message}`,
    });
    await loadOverview();
  };

  const handleRebuild = async (revisionId: string) => {
    if (!session) return;
    const res = await fetch(`/api/v1/admin/results/revisions/${revisionId}/rebuild-merit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.accessToken}` },
    });
    const json = await res.json();
    if (res.ok && json.exactMatch) {
      void message.success('Merit list deleted & rebuilt with IDENTICAL SHA-256 hash!');
    }
    setNotice({
      type: res.ok && json.exactMatch ? 'success' : 'error',
      text: `Rebuild check: exactMatch=${String(json.exactMatch)} (${String(json.rebuiltMeritHash).slice(0, 16)}...)`,
    });
    await loadOverview();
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
      {notice ? <Alert type={notice.type} showIcon closable message={notice.text} /> : null}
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
