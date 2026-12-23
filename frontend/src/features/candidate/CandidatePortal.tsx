import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Col,
  Descriptions,
  Form,
  Image,
  Input,
  Radio,
  Row,
  Select,
  Space,
  Steps,
  Table,
  Tag,
  Typography,
  Upload,
} from 'antd';
import {
  CheckCircleOutlined,
  CreditCardOutlined,
  ReloadOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { ApiError, apiRequest } from '../../shared/api/client';
import type {
  ApplicationData,
  AuthSession,
  CandidateDocumentData,
  CandidateProfileData,
  PaymentIntentData,
  ReferenceData,
} from '../../types';

const { Text, Paragraph } = Typography;

interface CandidatePortalProps {
  session: AuthSession | null;
  onAuthenticated: (nextSession: AuthSession) => void;
}

export function CandidatePortal({ session, onAuthenticated }: CandidatePortalProps) {
  const { message } = App.useApp();
  const [authMode, setAuthMode] = useState<'login' | 'register'>('register');
  const [authBusy, setAuthBusy] = useState(false);

  const [refData, setRefData] = useState<ReferenceData>({ districts: [], departments: [] });
  const [profile, setProfile] = useState<CandidateProfileData | null>(null);
  const [documents, setDocuments] = useState<CandidateDocumentData[]>([]);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [applications, setApplications] = useState<ApplicationData[]>([]);
  const [payments, setPayments] = useState<PaymentIntentData[]>([]);
  const [allocation, setAllocation] = useState<{
    centre_code: string;
    centre_name: string;
    district_code: string;
    shift_code: string;
    exam_date: string;
    start_time: string;
    end_time: string;
    seat_number: number;
    allocation_version: number;
    is_accessible_seat: boolean;
    status: string;
  } | null>(null);
  const [admitCards, setAdmitCards] = useState<
    Array<{
      id: string;
      card_number: string;
      card_version: number;
      status: string;
      invalidation_reason: string | null;
      allocation_version: number;
      photo_version: number;
      download_count: number;
      qrToken: string;
    }>
  >([]);
  const [selectedDocType, setSelectedDocType] = useState<string>('ID_PROOF');
  const [busyAction, setBusyAction] = useState(false);
  const [lastPaymentNotice, setLastPaymentNotice] = useState<string | null>(null);

  const [profileForm] = Form.useForm();
  const [appForm] = Form.useForm();

  const candidateId = session?.claims.role === 'CANDIDATE' ? session.claims.candidateId : undefined;

  const authHeaders = useCallback(
    (): Record<string, string> =>
      session ? { Authorization: `Bearer ${session.accessToken}` } : {},
    [session],
  );

  const loadReferenceData = useCallback(async () => {
    try {
      const json = await apiRequest<ReferenceData>('/api/v1/applications/reference-data');
      setRefData(json);
    } catch {
      // ignore initial offline error
    }
  }, []);

  const refreshCandidateData = useCallback(async () => {
    if (!candidateId || !session) return;
    const token = session.accessToken;
    const [profOut, appsOut, payOut, allocOut, cardsOut] = await Promise.allSettled([
      apiRequest<{
        profile: CandidateProfileData | null;
        documents: CandidateDocumentData[];
        photoUrl: string | null;
      }>(`/api/v1/candidates/${candidateId}/profile`, { token }),
      apiRequest<{ applications: ApplicationData[] }>(
        `/api/v1/candidates/${candidateId}/applications`,
        { token },
      ),
      apiRequest<{ payments: PaymentIntentData[] }>(`/api/v1/candidates/${candidateId}/payments`, {
        token,
      }),
      apiRequest<{ activeAllocation: typeof allocation }>(
        `/api/v1/candidates/${candidateId}/allocation`,
        { token },
      ),
      apiRequest<{ history: typeof admitCards }>(`/api/v1/candidates/${candidateId}/admit-cards`, {
        token,
      }),
    ]);

    if (profOut.status === 'fulfilled') {
      const data = profOut.value;
      setProfile(data.profile);
      setDocuments(data.documents ?? []);
      setPhotoUrl(data.photoUrl);
      if (data.profile) {
        profileForm.setFieldsValue({
          fullName: data.profile.fullName,
          dob: data.profile.dob.slice(0, 10),
          gender: data.profile.gender,
          category: data.profile.category,
          isPwd: data.profile.isPwd,
          groundFloor: Boolean(data.profile.accessibilityNeeds?.groundFloor),
          scribeExtraTime: Boolean(data.profile.accessibilityNeeds?.scribeExtraTime),
        });
      }
    }
    if (appsOut.status === 'fulfilled') {
      setApplications(appsOut.value.applications ?? []);
    }
    if (payOut.status === 'fulfilled') {
      setPayments(payOut.value.payments ?? []);
    }
    if (allocOut.status === 'fulfilled') {
      setAllocation(allocOut.value.activeAllocation ?? null);
    }
    if (cardsOut.status === 'fulfilled') {
      setAdmitCards(cardsOut.value.history ?? []);
    }
  }, [candidateId, profileForm, session]);

  useEffect(() => {
    void loadReferenceData();
  }, [loadReferenceData]);

  useEffect(() => {
    void refreshCandidateData();
  }, [refreshCandidateData]);

  const handleAuthSubmit = async (values: { email: string; phone?: string; password: string }) => {
    setAuthBusy(true);
    try {
      const endpoint = authMode === 'register' ? '/api/v1/auth/register' : '/api/v1/auth/login';
      const json = await apiRequest<{
        accessToken?: string;
        claims?: AuthSession['claims'];
        candidate?: { email: string };
      }>(endpoint, { method: 'POST', body: values });
      if (!json.accessToken || !json.claims) {
        void message.error('Authentication response was incomplete.');
        return;
      }
      onAuthenticated({
        accessToken: json.accessToken,
        claims: json.claims,
        email: json.candidate?.email ?? values.email,
      });
      void message.success(
        authMode === 'register' ? 'Candidate registered & signed in!' : 'Signed in!',
      );
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Authentication failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSaveProfile = async (values: {
    fullName: string;
    dob: string;
    gender: 'MALE' | 'FEMALE' | 'OTHER';
    category: 'GEN' | 'OBC' | 'EWS' | 'SC' | 'ST';
    isPwd?: boolean;
    groundFloor?: boolean;
    scribeExtraTime?: boolean;
  }) => {
    if (!candidateId || !session) return;
    setBusyAction(true);
    try {
      await apiRequest(`/api/v1/candidates/${candidateId}/profile`, {
        method: 'PUT',
        token: session.accessToken,
        body: {
          fullName: values.fullName,
          dob: values.dob,
          gender: values.gender,
          category: values.category,
          isPwd: Boolean(values.isPwd),
          accessibilityNeeds: {
            groundFloor: Boolean(values.groundFloor),
            scribeExtraTime: Boolean(values.scribeExtraTime),
          },
        },
      });
      void message.success('Profile saved!');
      await refreshCandidateData();
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Failed to save profile.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleUploadAsset = async (
    kind: 'photo' | 'documents',
    file: File,
    docType?: string,
  ): Promise<boolean> => {
    if (!candidateId || !session) return false;
    setBusyAction(true);
    try {
      const formData = new FormData();
      if (docType) {
        formData.append('docType', docType);
      }
      formData.append('file', file);
      await apiRequest(`/api/v1/candidates/${candidateId}/${kind}`, {
        method: 'POST',
        token: session.accessToken,
        body: formData,
      });
      void message.success(kind === 'photo' ? 'Photograph uploaded!' : `${docType} uploaded!`);
      await refreshCandidateData();
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Asset upload failed.');
    } finally {
      setBusyAction(false);
    }
    return false;
  };

  const handleSubmitApplication = async (values: {
    district1: string;
    district2: string;
    district3: string;
    departmentPreferences: string[];
  }) => {
    if (!candidateId || !session) return;
    setBusyAction(true);
    try {
      await apiRequest(`/api/v1/candidates/${candidateId}/applications`, {
        method: 'POST',
        token: session.accessToken,
        body: {
          districtPreferences: [values.district1, values.district2, values.district3],
          departmentPreferences: values.departmentPreferences,
        },
      });
      void message.success('Application submitted!');
      await refreshCandidateData();
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Application submission failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleInitiatePayment = async (applicationId: string) => {
    if (!session) return;
    setBusyAction(true);
    setLastPaymentNotice(null);
    try {
      const json = await apiRequest<{ message?: string; idempotentReplay?: boolean }>(
        '/api/v1/payments/initiate',
        {
          method: 'POST',
          token: session.accessToken,
          body: { applicationId },
        },
      );
      setLastPaymentNotice(
        `${json.message ?? 'Payment requested'}${
          json.idempotentReplay ? ' (Idempotent Replay)' : ''
        }`,
      );
      await refreshCandidateData();
      window.setTimeout(() => void refreshCandidateData(), 800);
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Payment initiation failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleReconcile = async (intentId: string) => {
    if (!session) return;
    setBusyAction(true);
    try {
      const json = await apiRequest<{ outcomeState: string }>(
        `/api/v1/payments/${intentId}/reconcile`,
        { method: 'POST', token: session.accessToken },
      );
      void message.info(`Reconcile result: ${json.outcomeState}`);
      await refreshCandidateData();
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : 'Reconcile failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const currentApp = applications[0];
  const stepCurrent = currentApp
    ? currentApp.status === 'PAYMENT_CONFIRMED'
      ? 4
      : 3
    : profile?.photoObjectKey
      ? 2
      : profile
        ? 1
        : 0;

  if (!candidateId) {
    return (
      <Row gutter={16}>
        <Col xs={24} md={12}>
          <Card
            title="Candidate Account Access (Real Registration & Login)"
            extra={
              <Radio.Group
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value)}
                size="small"
              >
                <Radio.Button value="register">Register</Radio.Button>
                <Radio.Button value="login">Login</Radio.Button>
              </Radio.Group>
            }
          >
            <Paragraph type="secondary">
              Creates a real password-hashed account in <Text code>application.candidates</Text> and
              receives an RS256 JWT from the API Gateway.
            </Paragraph>
            <Form layout="vertical" onFinish={(v) => void handleAuthSubmit(v)}>
              <Form.Item name="email" label="Email" rules={[{ required: true, type: 'email' }]}>
                <Input placeholder="candidate@example.com" />
              </Form.Item>
              {authMode === 'register' ? (
                <Form.Item
                  name="phone"
                  label="Phone (10-15 digits)"
                  rules={[{ required: true, pattern: /^[0-9]{10,15}$/ }]}
                >
                  <Input placeholder="9876543210" />
                </Form.Item>
              ) : null}
              <Form.Item
                name="password"
                label="Password (min 8 chars)"
                rules={[{ required: true, min: 8 }]}
              >
                <Input.Password placeholder="StrongPassword123" />
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={authBusy}>
                {authMode === 'register' ? 'Register Candidate' : 'Sign In'}
              </Button>
            </Form>
          </Card>
        </Col>
        <Col xs={24} md={12}>
          <Alert
            type="info"
            showIcon
            message="Active Session Is Not a Registered Candidate"
            description="Sign in or register on the left to complete the candidate workflow: profile, photo/document upload to object storage, 3 district preferences, fee calculation, and idempotent payment."
          />
        </Col>
      </Row>
    );
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        extra={
          <Button icon={<ReloadOutlined />} onClick={() => void refreshCandidateData()}>
            Refresh Candidate State
          </Button>
        }
      >
        <Steps
          size="small"
          current={stepCurrent}
          items={[
            { title: 'Registered' },
            { title: 'Profile Saved' },
            { title: 'Photo in MinIO' },
            { title: 'Application Submitted' },
            { title: 'Fee Confirmed' },
          ]}
        />
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card title="1. Candidate Profile & Accessibility">
            <Form
              form={profileForm}
              layout="vertical"
              initialValues={{ gender: 'MALE', category: 'GEN', dob: '1999-05-15' }}
              onFinish={(v) => void handleSaveProfile(v)}
            >
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item name="fullName" label="Full Name" rules={[{ required: true }]}>
                    <Input placeholder="Aarav Sharma" />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item
                    name="dob"
                    label="DOB (YYYY-MM-DD)"
                    rules={[{ required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ }]}
                  >
                    <Input placeholder="1999-05-15" />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item name="gender" label="Gender" rules={[{ required: true }]}>
                    <Select
                      options={[
                        { label: 'MALE', value: 'MALE' },
                        { label: 'FEMALE', value: 'FEMALE' },
                        { label: 'OTHER', value: 'OTHER' },
                      ]}
                    />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item name="category" label="Category" rules={[{ required: true }]}>
                    <Select
                      options={[
                        { label: 'GEN (₹500)', value: 'GEN' },
                        { label: 'OBC (₹500)', value: 'OBC' },
                        { label: 'EWS (₹500)', value: 'EWS' },
                        { label: 'SC (₹250)', value: 'SC' },
                        { label: 'ST (₹250)', value: 'ST' },
                      ]}
                    />
                  </Form.Item>
                </Col>
              </Row>
              <Space wrap style={{ marginBottom: 12 }}>
                <Form.Item name="isPwd" valuePropName="checked" noStyle>
                  <Checkbox>PwD Candidate (₹0 Fee Waiver)</Checkbox>
                </Form.Item>
                <Form.Item name="groundFloor" valuePropName="checked" noStyle>
                  <Checkbox>Ground Floor Required</Checkbox>
                </Form.Item>
                <Form.Item name="scribeExtraTime" valuePropName="checked" noStyle>
                  <Checkbox>Scribe / Extra Time</Checkbox>
                </Form.Item>
              </Space>
              <div>
                <Button type="primary" htmlType="submit" loading={busyAction}>
                  Save Profile
                </Button>
              </div>
            </Form>
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card
            title="2. Photograph & Documents (MinIO S3 + Presigned URLs)"
            extra={profile ? <Tag color="blue">Photo Version v{profile.photoVersion}</Tag> : null}
          >
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Space align="start">
                <Upload
                  accept="image/png,image/jpeg,image/webp"
                  showUploadList={false}
                  beforeUpload={(file) => handleUploadAsset('photo', file)}
                >
                  <Button icon={<UploadOutlined />} disabled={!profile} loading={busyAction}>
                    Upload Photograph
                  </Button>
                </Upload>
                {photoUrl ? (
                  <Image
                    src={photoUrl}
                    width={84}
                    height={84}
                    style={{ objectFit: 'cover', borderRadius: 6, border: '1px solid #cbd5e1' }}
                    alt="Candidate Photo"
                  />
                ) : (
                  <Text type="secondary">Save profile first, then upload JPEG/PNG/WebP photo.</Text>
                )}
              </Space>

              <Space>
                <Select
                  value={selectedDocType}
                  onChange={setSelectedDocType}
                  style={{ width: 170 }}
                  options={[
                    { label: 'ID_PROOF', value: 'ID_PROOF' },
                    { label: 'CATEGORY_CERT', value: 'CATEGORY_CERT' },
                    { label: 'PWD_CERT', value: 'PWD_CERT' },
                    { label: 'SIGNATURE', value: 'SIGNATURE' },
                  ]}
                />
                <Upload
                  accept="application/pdf,image/png,image/jpeg"
                  showUploadList={false}
                  beforeUpload={(file) => handleUploadAsset('documents', file, selectedDocType)}
                >
                  <Button icon={<UploadOutlined />} loading={busyAction}>
                    Upload Document
                  </Button>
                </Upload>
              </Space>

              <Table
                size="small"
                pagination={false}
                rowKey="id"
                dataSource={documents}
                columns={[
                  { title: 'Type', dataIndex: 'docType' },
                  { title: 'Object Key', dataIndex: 'objectKey', ellipsis: true },
                  { title: 'Bytes', dataIndex: 'sizeBytes' },
                ]}
              />
            </Space>
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card title="3. Examination Application (3 Distinct Districts + Departments)">
            {currentApp ? (
              <Descriptions bordered size="small" column={1}>
                <Descriptions.Item label="Application Number">
                  <Text strong>{currentApp.applicationNumber}</Text>
                </Descriptions.Item>
                <Descriptions.Item label="Status">
                  <Tag
                    color={
                      currentApp.status === 'PAYMENT_CONFIRMED'
                        ? 'success'
                        : currentApp.status === 'PAYMENT_FAILED'
                          ? 'error'
                          : 'processing'
                    }
                  >
                    {currentApp.status}
                  </Tag>
                </Descriptions.Item>
                <Descriptions.Item label="Calculated Fee (Authoritative)">
                  ₹{(currentApp.calculatedFeePaise / 100).toFixed(2)} ({currentApp.feeCategory})
                </Descriptions.Item>
                <Descriptions.Item label="District Preferences">
                  {currentApp.districtPreferences.join(' → ')}
                </Descriptions.Item>
                <Descriptions.Item label="Department Preferences">
                  {currentApp.departmentPreferences.join(', ')}
                </Descriptions.Item>
              </Descriptions>
            ) : (
              <Form
                form={appForm}
                layout="vertical"
                onFinish={(v) => void handleSubmitApplication(v)}
              >
                <Row gutter={8}>
                  {(['district1', 'district2', 'district3'] as const).map((field, idx) => (
                    <Col span={8} key={field}>
                      <Form.Item
                        name={field}
                        label={`District #${idx + 1}`}
                        dependencies={['district1', 'district2', 'district3']}
                        rules={[
                          { required: true, message: 'Select a district.' },
                          ({ getFieldValue }) => ({
                            validator(_, value: string | undefined) {
                              if (!value) return Promise.resolve();
                              const picks = [
                                getFieldValue('district1') as string | undefined,
                                getFieldValue('district2') as string | undefined,
                                getFieldValue('district3') as string | undefined,
                              ].filter(Boolean);
                              const occurrences = picks.filter((p) => p === value).length;
                              if (occurrences > 1) {
                                return Promise.reject(
                                  new Error('Please select 3 distinct district preferences.'),
                                );
                              }
                              return Promise.resolve();
                            },
                          }),
                        ]}
                      >
                        <Select
                          options={refData.districts.map((d) => ({
                            label: `${d.code} (${d.name})`,
                            value: d.code,
                          }))}
                        />
                      </Form.Item>
                    </Col>
                  ))}
                </Row>
                <Form.Item
                  name="departmentPreferences"
                  label="Ranked Recruiting Departments"
                  rules={[{ required: true }]}
                >
                  <Select
                    mode="multiple"
                    options={refData.departments.map((d) => ({
                      label: `${d.code} (${d.name})`,
                      value: d.code,
                    }))}
                  />
                </Form.Item>
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={!profile?.photoObjectKey}
                  loading={busyAction}
                >
                  Submit Application & Calculate Fee
                </Button>
              </Form>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card
            title={
              <Space>
                <CreditCardOutlined />
                <span>4. Fee Payment & Idempotency Tracking</span>
              </Space>
            }
          >
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              {lastPaymentNotice ? (
                <Alert type="info" showIcon message={lastPaymentNotice} />
              ) : null}

              {currentApp &&
              currentApp.calculatedFeePaise > 0 &&
              currentApp.status !== 'PAYMENT_CONFIRMED' ? (
                <Space>
                  <Button
                    type="primary"
                    icon={<CreditCardOutlined />}
                    loading={busyAction}
                    onClick={() => void handleInitiatePayment(currentApp.id)}
                  >
                    Pay ₹{(currentApp.calculatedFeePaise / 100).toFixed(2)} Now
                  </Button>
                  <Button
                    loading={busyAction}
                    onClick={() => void handleInitiatePayment(currentApp.id)}
                  >
                    Simulate Duplicate Pay Click
                  </Button>
                </Space>
              ) : currentApp?.status === 'PAYMENT_CONFIRMED' ? (
                <Alert
                  type="success"
                  showIcon
                  icon={<CheckCircleOutlined />}
                  message={
                    currentApp.calculatedFeePaise === 0
                      ? 'Fee waiver applied (₹0.00). Application is confirmed for centre allocation.'
                      : 'Payment Confirmed! Application is eligible for examination centre allocation.'
                  }
                />
              ) : currentApp && currentApp.calculatedFeePaise === 0 ? (
                <Alert
                  type="info"
                  showIcon
                  message="Eligible fee waiver (₹0.00) — no payment required."
                />
              ) : (
                <Text type="secondary">Submit an application first to initiate payment.</Text>
              )}

              <Table
                size="small"
                pagination={false}
                rowKey="id"
                dataSource={payments}
                columns={[
                  {
                    title: 'Status',
                    dataIndex: 'status',
                    render: (st: string) => (
                      <Tag
                        color={st === 'SUCCEEDED' ? 'success' : st === 'FAILED' ? 'error' : 'gold'}
                      >
                        {st}
                      </Tag>
                    ),
                  },
                  {
                    title: 'Amount',
                    dataIndex: 'amountPaise',
                    render: (p: number) => `₹${(p / 100).toFixed(2)}`,
                  },
                  {
                    title: 'Events',
                    render: (_: unknown, row: PaymentIntentData) =>
                      row.transactions.map((t) => t.eventType).join(', '),
                  },
                  {
                    title: 'Action',
                    render: (_: unknown, row: PaymentIntentData) =>
                      row.status !== 'SUCCEEDED' ? (
                        <Button size="small" onClick={() => void handleReconcile(row.id)}>
                          Reconcile
                        </Button>
                      ) : null,
                  },
                ]}
              />
            </Space>
          </Card>
        </Col>
      </Row>

      <Card title="5. Examination Centre & Shift Allocation">
        {allocation ? (
          <Descriptions bordered size="small" column={2}>
            <Descriptions.Item label="Centre">
              {allocation.centre_name} ({allocation.centre_code})
            </Descriptions.Item>
            <Descriptions.Item label="District">{allocation.district_code}</Descriptions.Item>
            <Descriptions.Item label="Shift">
              {allocation.shift_code} ({allocation.exam_date.slice(0, 10)} {allocation.start_time}–
              {allocation.end_time})
            </Descriptions.Item>
            <Descriptions.Item label="Seat Number">
              <Tag color="blue">Seat #{allocation.seat_number}</Tag> (v
              {allocation.allocation_version})
            </Descriptions.Item>
            <Descriptions.Item label="Accessible Seat">
              {allocation.is_accessible_seat ? 'Yes (Reserved Accessible)' : 'Standard'}
            </Descriptions.Item>
            <Descriptions.Item label="Status">
              <Tag color={allocation.status === 'ACTIVE' ? 'success' : 'warning'}>
                {allocation.status}
              </Tag>
            </Descriptions.Item>
          </Descriptions>
        ) : (
          <Text type="secondary">
            Allocation not assigned yet. Once Examination Administrator runs deterministic
            allocation, your seat will appear here.
          </Text>
        )}
      </Card>

      <Card title="6. Admit Card PDF & Signed QR Token">
        {admitCards.length > 0 ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={admitCards}
              columns={[
                { title: 'Card Number', dataIndex: 'card_number' },
                { title: 'Ver', dataIndex: 'card_version', render: (v: number) => `v${v}` },
                {
                  title: 'Status',
                  dataIndex: 'status',
                  render: (st: string) => (
                    <Tag color={st === 'VALID' ? 'success' : st === 'INVALID' ? 'red' : 'orange'}>
                      {st}
                    </Tag>
                  ),
                },
                { title: 'Photo', dataIndex: 'photo_version', render: (v: number) => `v${v}` },
                {
                  title: 'Reason',
                  dataIndex: 'invalidation_reason',
                  render: (r: string | null) => r ?? '—',
                },
                { title: 'Downloads', dataIndex: 'download_count' },
                {
                  title: 'Actions',
                  render: (_: unknown, row) => (
                    <Space>
                      <Button
                        size="small"
                        type={row.status === 'VALID' ? 'primary' : 'default'}
                        onClick={() => {
                          void (async () => {
                            if (!candidateId || !session) return;
                            const res = await fetch(
                              `/api/v1/candidates/${candidateId}/admit-cards/${row.id}/download`,
                              { headers: authHeaders() },
                            );
                            if (!res.ok) {
                              void message.error('Download failed');
                              return;
                            }
                            const blob = await res.blob();
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `${row.card_number}.pdf`;
                            a.click();
                            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                            await refreshCandidateData();
                          })();
                        }}
                      >
                        Download PDF
                      </Button>
                      <Button
                        size="small"
                        onClick={() => {
                          void (async () => {
                            if (!navigator.clipboard) {
                              void message.error('Clipboard API unavailable in this browser.');
                              return;
                            }
                            try {
                              await navigator.clipboard.writeText(row.qrToken);
                              void message.success('Signed QR token copied!');
                            } catch {
                              void message.error('Failed to copy QR token.');
                            }
                          })();
                        }}
                      >
                        Copy QR Token
                      </Button>
                    </Space>
                  ),
                },
              ]}
            />
          </Space>
        ) : (
          <Text type="secondary">
            Admit card not generated yet. Once Examination Administrator queues Admit Card
            Generation, your official PDF and signed QR token will appear here.
          </Text>
        )}
      </Card>
    </Space>
  );
}
