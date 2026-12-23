import crypto from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface AdmitCardRenderInput {
  cardNumber: string;
  cardVersion: number;
  applicationNumber: string;
  fullName: string;
  centreCode: string;
  centreName: string;
  districtCode: string;
  address: string;
  shiftCode: string;
  examDate: string;
  startTime: string;
  endTime: string;
  seatNumber: number;
  isAccessibleSeat: boolean;
  photoVersion: number;
  allocationVersion: number;
  qrToken: string;
  generatedAtIso: string;
  photoBuffer?: Buffer | null;
}

export async function renderAdmitCardPdf(
  input: AdmitCardRenderInput,
): Promise<{ pdfBuffer: Buffer; pdfSha256: string }> {
  const qrPngBuffer = await QRCode.toBuffer(input.qrToken, {
    type: 'png',
    width: 140,
    margin: 1,
    errorCorrectionLevel: 'M',
  });

  const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header band
    doc.rect(42, 42, 511, 64).fill('#1e3a8a');
    doc.fillColor('#ffffff').fontSize(20).font('Helvetica-Bold').text('PARIKSHAHUB', 58, 56);
    doc
      .fontSize(11)
      .font('Helvetica')
      .text('Government Recruitment Board — Official Admit Card', 58, 82);
    doc
      .fontSize(10)
      .font('Helvetica-Bold')
      .text(`CARD VERSION v${input.cardVersion}`, 430, 62, { width: 110, align: 'right' });

    // Metadata box
    doc
      .fillColor('#111827')
      .fontSize(12)
      .font('Helvetica-Bold')
      .text('Candidate & Card Summary', 42, 128);
    doc.moveTo(42, 146).lineTo(553, 146).stroke('#cbd5e1');

    const leftX = 42;
    const valX = 185;
    let y = 160;
    const row = (label: string, value: string) => {
      doc.fontSize(10).font('Helvetica-Bold').fillColor('#475569').text(label, leftX, y);
      doc.fontSize(10).font('Helvetica').fillColor('#0f172a').text(value, valX, y, { width: 220 });
      y += 22;
    };

    row('Admit Card Number:', input.cardNumber);
    row('Application Number:', input.applicationNumber);
    row('Candidate Name:', input.fullName);
    row('Photo Version:', `v${input.photoVersion}`);
    row('Allocation Version:', `v${input.allocationVersion}`);
    row(
      'Accessibility Seat:',
      input.isAccessibleSeat ? 'YES (Ground Floor / Accessible)' : 'Standard',
    );

    // Photo frame on the right
    doc.rect(430, 158, 115, 130).stroke('#64748b');
    if (input.photoBuffer && input.photoBuffer.length > 0) {
      try {
        doc.image(input.photoBuffer, 434, 162, {
          fit: [107, 122],
          align: 'center',
          valign: 'center',
        });
      } catch {
        doc
          .fontSize(9)
          .fillColor('#64748b')
          .text(`Photo v${input.photoVersion}\n(Unavailable)`, 438, 210, {
            width: 99,
            align: 'center',
          });
      }
    } else {
      doc
        .fontSize(9)
        .fillColor('#64748b')
        .text(`Photo v${input.photoVersion}\n(Placeholder)`, 438, 210, {
          width: 99,
          align: 'center',
        });
    }

    // Examination venue section
    y = Math.max(y + 18, 310);
    doc
      .fillColor('#111827')
      .fontSize(12)
      .font('Helvetica-Bold')
      .text('Examination Centre & Shift', 42, y);
    y += 18;
    doc.moveTo(42, y).lineTo(553, y).stroke('#cbd5e1');
    y += 16;

    row('Centre Code:', input.centreCode);
    row('Centre Name:', input.centreName);
    row('District:', input.districtCode);
    row('Venue Address:', input.address);
    row('Shift:', `${input.shiftCode} (${input.examDate})`);
    row('Reporting Window:', `${input.startTime} - ${input.endTime}`);
    row('Allocated Seat No:', String(input.seatNumber));

    // QR Code Verification block
    y += 14;
    doc.rect(42, y, 511, 145).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.image(qrPngBuffer, 58, y + 14, { width: 118, height: 118 });
    doc
      .fillColor('#0f172a')
      .fontSize(11)
      .font('Helvetica-Bold')
      .text('HMAC-SHA256 Signed QR Verification Token', 194, y + 26);
    doc
      .fillColor('#475569')
      .fontSize(9)
      .font('Helvetica')
      .text(
        'This QR code is cryptographically signed by ParikshaHub. Verification at the examination centre always checks the authoritative PostgreSQL card status so replaced or cancelled cards are rejected immediately.',
        194,
        y + 48,
        { width: 340 },
      );
    doc
      .fillColor('#1e293b')
      .fontSize(8)
      .font('Courier')
      .text(input.qrToken, 194, y + 92, { width: 340 });

    // Footer
    doc
      .fillColor('#64748b')
      .fontSize(8)
      .font('Helvetica')
      .text(
        `Generated at ${input.generatedAtIso} • ParikshaHub Distributed Examination Platform`,
        42,
        780,
        { width: 511, align: 'center' },
      );

    doc.end();
  });

  const pdfSha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
  return { pdfBuffer, pdfSha256 };
}
