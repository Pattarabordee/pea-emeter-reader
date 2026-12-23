import { expect, test } from 'vitest';
import workflow from '../.github/workflows/pages.yml?raw';
import readme from '../README.md?raw';

test('README tells staff in Thai what the app keeps and cannot do', () => {
  for (const t of ['ไม่ใช่ระบบทางการของ กฟภ.', 'ยังไม่ได้ยืนยันกับมิเตอร์ทุกยี่ห้อ', 'ไม่เขียนค่าลงมิเตอร์', 'สำรองทั้งหมด (ไฟล์เดียว)', 'ล้างข้อมูลในเครื่องนี้', 'สำหรับนักพัฒนา'])
    expect(readme).toContain(t);
});

test('CI builds on a Node release that is still supported', () => {
  expect(workflow).toMatch(/node-version: 24\b/);
});
