import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { store, saveStore, resetStore, getOrCreateUserChat } from './server/store.ts';
import { approveAndExecuteSafe, createApprovalRequest, generateEnrollmentPdfBuffer } from './server/tools.ts';
import { runAcadexAgent, runAcadexAgentStream, summarizeSubjectNotes } from './server/agent.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '2mb' }));

function toFiniteNum(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Auth routes
app.post('/api/auth/login', (req, res) => {
  const { identifier, password } = req.body || {};
  const cleanId = String(identifier || '').trim();
  const cleanPass = String(password || '').trim();

  let matchedUser = null;
  for (const account of store.users.values()) {
    if (account.username === cleanId || account.email.toLowerCase() === cleanId.toLowerCase()) {
      matchedUser = account;
      break;
    }
  }

  if (!matchedUser || matchedUser.password !== cleanPass) {
    res.status(401).json({ ok: false, error: 'بيانات الدخول غير صحيحة.' });
    return;
  }

  res.json({
    ok: true,
    user: {
      username: matchedUser.username,
      role: matchedUser.role,
      email: matchedUser.email,
    },
  });
});

app.post('/api/auth/forgot-password', (req, res) => {
  const { email } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();

  let matchedUser = null;
  for (const account of store.users.values()) {
    if (account.email.toLowerCase() === cleanEmail) {
      matchedUser = account;
      break;
    }
  }

  if (!matchedUser) {
    res.status(404).json({ ok: false, error: 'لم يتم العثور على حساب مرتبط بهذا البريد.' });
    return;
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  store.resetCodes.set(cleanEmail, { code, username: matchedUser.username });

  res.json({
    ok: true,
    previewCode: code,
    message: `لم يتم ضبط SMTP في البيئة؛ تم عرض كود التحقق للمعاينة. | كود التحقق: ${code}`,
  });
});

app.post('/api/auth/reset-password', (req, res) => {
  const { email, code, newPassword } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCode = String(code || '').trim();
  const cleanNew = String(newPassword || '').trim();

  const saved = store.resetCodes.get(cleanEmail);
  if (!saved || saved.code !== cleanCode || cleanNew.length < 4) {
    res.status(400).json({ ok: false, error: 'الكود غير صحيح أو كلمة المرور قصيرة.' });
    return;
  }

  const account = store.users.get(saved.username);
  if (account) {
    account.password = cleanNew;
    saveStore();
  }
  store.resetCodes.delete(cleanEmail);
  res.json({ ok: true, message: 'تم تحديث كلمة المرور بنجاح.' });
});

// State route
app.get('/api/state', (req, res) => {
  const username = String(req.query.username || '').trim();
  const role = String(req.query.role || 'student') === 'admin' ? 'admin' : 'student';
  const gov = String(req.query.gov || 'عمّان');

  const joinedSections = store.sections
    .map((s) => {
      const c = store.courses.find((course) => course.code === s.course_code);
      if (!c) return null;
      return {
        section_id: s.section_id,
        course_code: c.code,
        course_title: c.title,
        track_name: c.track_name,
        duration_weeks: c.duration_weeks,
        level: c.level,
        fee_jod: c.fee_jod,
        certificate_type: c.certificate_type,
        section_name: s.section_name,
        instructor: s.instructor || 'مجهول',
        training_mode: s.training_mode || 'حضوري',
        days_time: s.days_time,
        room: s.room,
        available_seats: s.available_seats,
        total_seats: s.total_seats,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.course_code.localeCompare(b.course_code) || a.section_id - b.section_id);

  const chatMessages = username ? getOrCreateUserChat(username, role, gov) : [];
  const savedCourses = username ? store.savedCourses[username] || [] : [];

  res.json({
    courses: store.courses,
    sections: joinedSections,
    students: store.students,
    approvals: store.approvals,
    enrollments: store.enrollments,
    savedCourses,
    settings: store.settings,
    chatMessages,
  });
});

// Chat routes
app.post('/api/chat', async (req, res) => {
  const { username, role, gov, studyMode, prefsText, message } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanMsg = String(message || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');

  if (!cleanUser || !cleanMsg) {
    res.status(400).json({ ok: false, error: 'الرسالة أو المستخدم غير صالح.' });
    return;
  }

  const history = getOrCreateUserChat(cleanUser, userRole, branch);
  const historyClean = history.map((m) => ({ role: m.role, content: m.content }));

  history.push({ role: 'user', content: cleanMsg, logs: [] });

  const roleTag = userRole === 'admin' ? 'المسؤول' : 'المتدرب';
  const contextPrefix =
    `[المتحدث: ${roleTag} (${cleanUser}) | الأكاديمية: ${store.settings.academy_name} | ` +
    `الفرع: ${branch} | الفترة: ${studyMode || 'مسائي'} | خيارات: ${prefsText || 'لا يوجد'} | السياسة: ${store.settings.academy_policy}]\n`;

  const agentResult = await runAcadexAgent(contextPrefix + cleanMsg, historyClean);

  history.push({
    role: 'assistant',
    content: agentResult.reply,
    logs: agentResult.tool_logs,
    sources: agentResult.sources,
    searchQueries: agentResult.searchQueries,
  });
  saveStore();

  res.json({
    ok: !agentResult.error,
    reply: agentResult.reply,
    logs: agentResult.tool_logs,
    sources: agentResult.sources,
    searchQueries: agentResult.searchQueries,
    chatMessages: history,
  });
});

app.post('/api/chat/stream', async (req, res) => {
  const { username, role, gov, studyMode, prefsText, message } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanMsg = String(message || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');

  if (!cleanUser || !cleanMsg) {
    res.status(400).json({ ok: false, error: 'الرسالة أو المستخدم غير صالح.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  req.socket?.setNoDelay?.(true);
  res.socket?.setNoDelay?.(true);
  res.flushHeaders?.();

  let clientClosed = false;
  req.on('close', () => {
    clientClosed = true;
  });

  const safeWriteSse = (payload: Record<string, unknown>) => {
    if (clientClosed || res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      clientClosed = true;
    }
  };

  const history = getOrCreateUserChat(cleanUser, userRole, branch);
  const historyClean = history.map((m) => ({ role: m.role, content: m.content }));
  history.push({ role: 'user', content: cleanMsg, logs: [] });

  const roleTag = userRole === 'admin' ? 'إدارة' : 'متدرب';
  const contextPrefix = `[${roleTag}:${cleanUser}|${branch}|${studyMode || 'مسائي'}|${prefsText || 'عادي'}]\n`;

  const agentResult = await runAcadexAgentStream(
    contextPrefix + cleanMsg,
    historyClean,
    (delta) => {
      safeWriteSse({ type: 'delta', text: delta });
    },
  );

  history.push({
    role: 'assistant',
    content: agentResult.reply,
    logs: agentResult.tool_logs,
    sources: agentResult.sources,
    searchQueries: agentResult.searchQueries,
  });
  saveStore();

  safeWriteSse({
    type: 'done',
    ok: !agentResult.error,
    chatMessages: history,
    toolUsed: agentResult.tool_logs.some((l) => 'tool' in l),
  });
  if (!res.writableEnded) {
    res.end();
  }
});

app.post('/api/chat/clear', (req, res) => {
  const { username, role, gov } = req.body || {};
  const cleanUser = String(username || '').trim();
  const userRole = role === 'admin' ? 'admin' : 'student';
  const branch = String(gov || 'عمّان');
  if (!cleanUser) {
    res.status(400).json({ ok: false });
    return;
  }
  store.chatHistories.delete(cleanUser);
  const chatMessages = getOrCreateUserChat(cleanUser, userRole, branch);
  saveStore();
  res.json({ ok: true, chatMessages });
});

// Subject Summarizer route
app.post('/api/summarize', async (req, res) => {
  const { subjectTitle, notes } = req.body || {};
  const cleanNotes = String(notes || '').trim();
  if (!cleanNotes) {
    res.status(400).json({ ok: false, error: 'أدخل نص المادة أو الملاحظات المراد تلخيصها.' });
    return;
  }
  const result = await summarizeSubjectNotes(String(subjectTitle || '').trim(), cleanNotes);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

// Admin Course & Section Creation
app.post('/api/courses', (req, res) => {
  const {
    code,
    title,
    track_name,
    duration_weeks,
    level,
    fee_jod,
    instructor,
    training_mode,
    section_name,
    days_time,
    room,
    total_seats,
  } = req.body || {};

  const cleanCode = String(code || '').trim().toUpperCase();
  const cleanTitle = String(title || '').trim();
  if (!cleanCode || !cleanTitle) {
    res.status(400).json({ ok: false, error: 'أدخل رمز الدورة واسمها.' });
    return;
  }

  const safeFee = Math.max(0, toFiniteNum(fee_jod, 75));
  const safeWeeks = Math.max(1, Math.round(toFiniteNum(duration_weeks, 6)));
  const existingCourse = store.courses.find((c) => c.code === cleanCode);
  if (existingCourse) {
    existingCourse.title = cleanTitle;
    existingCourse.level = String(level || 'مبتدئ');
    existingCourse.fee_jod = safeFee;
    existingCourse.duration_weeks = safeWeeks;
    existingCourse.track_name = String(track_name || 'قواعد البيانات والبيانات');
    existingCourse.certificate_type = 'شهادة إتمام معتمدة';
  } else {
    store.courses.push({
      course_id: store.nextIds.course++,
      code: cleanCode,
      title: cleanTitle,
      level: String(level || 'مبتدئ'),
      fee_jod: safeFee,
      duration_weeks: safeWeeks,
      track_name: String(track_name || 'قواعد البيانات والبيانات'),
      certificate_type: 'شهادة إتمام معتمدة',
    });
  }

  const seats = Math.max(1, Math.round(toFiniteNum(total_seats, 30)));
  store.sections.push({
    section_id: store.nextIds.section++,
    course_code: cleanCode,
    section_name: String(section_name || 'شعبة مسائية A').trim(),
    days_time: String(days_time || 'أحد وثلاثاء | 18:00 - 20:00').trim(),
    room: String(room || 'مختبر التدريب 1').trim(),
    total_seats: seats,
    available_seats: seats,
    instructor: String(instructor || 'مجهول').trim() || 'مجهول',
    training_mode: String(training_mode || 'حضوري'),
  });
  saveStore();

  res.json({ ok: true, message: 'تمت إضافة الدورة والشعبة بنجاح.' });
});

// Save / Unsave course per user (persisted until deleted by user)
app.post('/api/saved-courses', (req, res) => {
  const { username, course_code } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanCode = String(course_code || '').trim().toUpperCase();
  if (!cleanUser || !cleanCode) {
    res.status(400).json({ ok: false, error: 'بيانات غير مكتملة.' });
    return;
  }
  const existing = store.savedCourses[cleanUser] || [];
  if (!existing.includes(cleanCode)) {
    store.savedCourses[cleanUser] = [cleanCode, ...existing];
    saveStore();
  }
  res.json({ ok: true, savedCourses: store.savedCourses[cleanUser] });
});

app.delete('/api/saved-courses/:code', (req, res) => {
  const cleanCode = String(req.params.code || '').trim().toUpperCase();
  const cleanUser = String(req.query.username || req.body?.username || '').trim();
  if (!cleanUser || !cleanCode) {
    res.status(400).json({ ok: false, error: 'بيانات غير مكتملة.' });
    return;
  }
  const existing = store.savedCourses[cleanUser] || [];
  store.savedCourses[cleanUser] = existing.filter((c) => c !== cleanCode);
  saveStore();
  res.json({ ok: true, savedCourses: store.savedCourses[cleanUser] });
});

// Admin Delete Course (and its sections)
app.delete('/api/courses/:code', (req, res) => {
  const cleanCode = String(req.params.code || '').trim().toUpperCase();
  const courseIdx = store.courses.findIndex((c) => c.code === cleanCode);
  if (courseIdx === -1) {
    res.status(404).json({ ok: false, error: 'الدورة غير موجودة.' });
    return;
  }

  const removedSectionIds = new Set(
    store.sections.filter((s) => s.course_code === cleanCode).map((s) => s.section_id),
  );
  store.courses.splice(courseIdx, 1);
  store.sections = store.sections.filter((s) => s.course_code !== cleanCode);
  store.approvals = store.approvals.filter((a) => !removedSectionIds.has(a.section_id));
  store.enrollments = store.enrollments.filter((e) => !removedSectionIds.has(e.section_id));
  for (const stu of store.students) {
    if (stu.enrolled_section_id !== null && removedSectionIds.has(stu.enrolled_section_id)) {
      stu.enrolled_section_id = null;
    }
  }
  for (const uname of Object.keys(store.savedCourses)) {
    store.savedCourses[uname] = (store.savedCourses[uname] || []).filter((c) => c !== cleanCode);
  }

  saveStore();
  res.json({ ok: true, message: `تم حذف الدورة ${cleanCode} بنجاح.` });
});

// Admin Delete Section (removes parent course too if no sections remain)
app.delete('/api/sections/:sectionId', (req, res) => {
  const secId = Number(req.params.sectionId);
  if (!Number.isFinite(secId)) {
    res.status(400).json({ ok: false, error: 'معرّف الشعبة غير صالح.' });
    return;
  }
  const sec = store.sections.find((s) => s.section_id === secId);
  if (!sec) {
    res.status(404).json({ ok: false, error: 'الشعبة غير موجودة.' });
    return;
  }

  store.sections = store.sections.filter((s) => s.section_id !== secId);
  store.approvals = store.approvals.filter((a) => a.section_id !== secId);
  store.enrollments = store.enrollments.filter((e) => e.section_id !== secId);
  for (const stu of store.students) {
    if (stu.enrolled_section_id === secId) {
      stu.enrolled_section_id = null;
    }
  }

  const remainingForCourse = store.sections.some((s) => s.course_code === sec.course_code);
  if (!remainingForCourse) {
    store.courses = store.courses.filter((c) => c.code !== sec.course_code);
    for (const uname of Object.keys(store.savedCourses)) {
      store.savedCourses[uname] = (store.savedCourses[uname] || []).filter((c) => c !== sec.course_code);
    }
  }

  saveStore();
  res.json({ ok: true, message: `تم حذف الشعبة #${secId} بنجاح.` });
});

// Admin Student Update
app.put('/api/students/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const student = store.students.find((s) => s.student_code === code);
  if (!student) {
    res.status(404).json({ ok: false, error: 'المتدرب غير موجود.' });
    return;
  }

  const { student_category, track_or_major, course_goal, payment_status, attendance_rate } = req.body || {};
  if (student_category !== undefined) student.student_category = String(student_category);
  if (track_or_major !== undefined) student.track_or_major = String(track_or_major);
  if (course_goal !== undefined) student.course_goal = String(course_goal);
  if (payment_status !== undefined) student.payment_status = String(payment_status);
  if (attendance_rate !== undefined) {
    const parsedRate = Number(attendance_rate);
    if (Number.isFinite(parsedRate)) {
      student.attendance_rate = Math.min(100, Math.max(0, parsedRate));
    }
  }
  saveStore();

  res.json({ ok: true, message: 'تم تحديث بيانات المتدرب.' });
});

// Student Direct Approval Request & Admin Approvals
app.post('/api/approvals', (req, res) => {
  const { student_code, section_id, note } = req.body || {};
  const cleanCode = String(student_code || '').trim().toUpperCase();
  const secId = Number(section_id);

  if (!cleanCode || !Number.isFinite(secId)) {
    res.status(400).json({ ok: false, error: 'حدد كود المتدرب والشعبة المطلوبة.' });
    return;
  }

  const sec = store.sections.find((s) => s.section_id === secId);
  const course = sec ? store.courses.find((c) => c.code === sec.course_code) : undefined;
  if (!sec || !course) {
    res.status(404).json({ ok: false, error: 'الشعبة المطلوبة غير موجودة.' });
    return;
  }
  if (sec.available_seats <= 0) {
    res.status(400).json({ ok: false, error: 'لا توجد مقاعد شاغرة متبقية في هذه الشعبة.' });
    return;
  }

  const alreadyEnrolled = store.enrollments.some(
    (e) => e.student_code === cleanCode && e.section_id === secId,
  );
  if (alreadyEnrolled) {
    res.status(400).json({
      ok: false,
      error: `المتدرب ${cleanCode} مسجل ومعتمد بالفعل في الشعبة #${secId}.`,
    });
    return;
  }

  const duplicatePending = store.approvals.find(
    (a) => a.student_code === cleanCode && a.section_id === secId && a.status === 'PENDING',
  );
  if (duplicatePending) {
    res.status(400).json({
      ok: false,
      error: `يوجد طلب معلق بالفعل (#${duplicatePending.approval_id}) لهذا المتدرب في نفس الشعبة.`,
    });
    return;
  }

  const cleanNote = String(note || '').trim();
  const summary = `طلب تسجيل ${cleanCode} في ${course.code} - ${course.title} (${sec.section_name})${cleanNote ? ` | ملاحظة: ${cleanNote}` : ''}`;
  const created = createApprovalRequest('ENROLLMENT', cleanCode, secId, course.fee_jod, summary);
  res.json({
    ok: true,
    approval_id: created.approval_id,
    message: `تم إرسال طلب التسجيل #${created.approval_id} إلى الإدارة بنجاح.`,
  });
});

// Admin Approvals & Receipts
app.post('/api/approvals/:id/approve', (req, res) => {
  const approvalId = Number(req.params.id);
  if (!Number.isFinite(approvalId)) {
    res.status(400).json({ ok: false, error: 'رقم الطلب غير صالح.' });
    return;
  }
  const result = approveAndExecuteSafe(approvalId);
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/approvals/:id/reject', (req, res) => {
  const approvalId = Number(req.params.id);
  if (!Number.isFinite(approvalId)) {
    res.status(400).json({ ok: false, error: 'رقم الطلب غير صالح.' });
    return;
  }
  const appr = store.approvals.find((a) => a.approval_id === approvalId);
  if (!appr) {
    res.status(404).json({ ok: false, error: 'طلب الموافقة غير موجود.' });
    return;
  }
  appr.status = 'REJECTED';
  saveStore();
  res.json({ ok: true, message: 'تم رفض الطلب.' });
});

app.delete('/api/approvals/:id', (req, res) => {
  const approvalId = Number(req.params.id);
  if (!Number.isFinite(approvalId)) {
    res.status(400).json({ ok: false, error: 'رقم الطلب غير صالح.' });
    return;
  }
  const idx = store.approvals.findIndex((a) => a.approval_id === approvalId);
  if (idx === -1) {
    res.status(404).json({ ok: false, error: 'الطلب غير موجود.' });
    return;
  }
  store.approvals.splice(idx, 1);
  saveStore();
  res.json({ ok: true, message: `تم حذف الطلب #${approvalId}.` });
});

app.delete('/api/enrollments/:id', (req, res) => {
  const enrollmentId = Number(req.params.id);
  if (!Number.isFinite(enrollmentId)) {
    res.status(400).json({ ok: false, error: 'رقم التسجيل غير صالح.' });
    return;
  }
  const idx = store.enrollments.findIndex((e) => e.enrollment_id === enrollmentId);
  if (idx === -1) {
    res.status(404).json({ ok: false, error: 'التسجيل غير موجود.' });
    return;
  }
  const [removed] = store.enrollments.splice(idx, 1);
  const sec = store.sections.find((s) => s.section_id === removed.section_id);
  if (sec && sec.available_seats < sec.total_seats) {
    sec.available_seats += 1;
  }
  const stu = store.students.find((s) => s.student_code === removed.student_code);
  if (stu && stu.enrolled_section_id === removed.section_id) {
    const nextEnr = store.enrollments.find((e) => e.student_code === removed.student_code);
    stu.enrolled_section_id = nextEnr ? nextEnr.section_id : null;
  }
  saveStore();
  res.json({ ok: true, message: `تم حذف التسجيل #${enrollmentId} بنجاح.` });
});

app.get('/api/receipts/:enrollmentId/pdf', async (req, res) => {
  const enrollmentId = Number(req.params.enrollmentId);
  if (!Number.isFinite(enrollmentId)) {
    res.status(400).json({ error: 'رقم التسجيل غير صالح.' });
    return;
  }
  const enrollment = store.enrollments.find((e) => e.enrollment_id === enrollmentId);
  if (!enrollment) {
    res.status(404).json({ error: 'الإيصال غير موجود.' });
    return;
  }
  try {
    const pdfBuf = await generateEnrollmentPdfBuffer(enrollmentId);
    if (!pdfBuf) {
      res.status(404).json({ error: 'تعذر توليد الإيصال.' });
      return;
    }
    const filename = `acadex_receipt_approval_${enrollment.approval_id}_${enrollment.student_code}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'PDF generation failed' });
  }
});

// Admin Settings & Reset
app.put('/api/settings', (req, res) => {
  const { academy_name, academy_policy, menu_labels } = req.body || {};
  if (typeof academy_name === 'string' && academy_name.trim()) {
    store.settings.academy_name = academy_name.trim();
  }
  if (typeof academy_policy === 'string') {
    store.settings.academy_policy = academy_policy;
  }
  if (menu_labels && typeof menu_labels === 'object') {
    store.settings.menu_labels = {
      ...store.settings.menu_labels,
      ...menu_labels,
    };
  }
  saveStore();
  res.json({ ok: true, settings: store.settings });
});

app.post('/api/admin/reset-db', (_req, res) => {
  resetStore();
  res.json({ ok: true, message: 'تم إعادة بناء قاعدة البيانات وإضافة المواد الثمانية.' });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(3000, '0.0.0.0', () => {
    console.log('acadex server running on http://0.0.0.0:3000');
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
