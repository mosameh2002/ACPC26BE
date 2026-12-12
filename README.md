# ACPC Movement Control — backend & deployment

النظام له **ريبوين فقط للتطوير والنشر**:

- [acpc2026](https://github.com/mosameh2002/acpc2026): الواجهة، الانترو، صفحات الأدوار والإشعارات.
- [ACPC26BE](https://github.com/mosameh2002/ACPC26BE): الـAPI وقاعدة البيانات وملفات Docker وHTTPS والنسخ الاحتياطي.

**PostgreSQL خدمة على السيرفر، وليست ريبو ثالثًا.** المستخدمون والأكواد والطلبات والتنبيهات واشتراكات الأجهزة محفوظة في Docker volume مستقل. تحديث صورة التطبيق أو إعادة تشغيله لا يمسحهم. إدارة الأشخاص تتم من صفحة Admin نفسها.

## التشغيل السريع على سيرفر Linux

المطلوب: Git وDocker Engine مع Compose 2.17 أو أحدث، ودومين (أو subdomain) يشير إلى السيرفر.

```sh
git clone https://github.com/mosameh2002/ACPC26BE.git
cd ACPC26BE
sh deploy/install.sh mc.example.com
```

استبدل `mc.example.com` بالدومين الحقيقي. الأمر يجهّز `.env` بكلمات مرور وكود Admin عشوائيين، ويشغّل التطبيق وPostgreSQL وHTTPS. يحتاج المنفذين 80 و443.

لو على السيرفر Nginx أو Caddy يعمل بالفعل، استخدم `sh deploy/install.sh --behind-proxy`، ثم وجّه الـproxy بـHTTPS إلى `http://127.0.0.1:8080` مع تمرير `X-Forwarded-For`.

كود أول Admin: `grep INITIAL_ADMIN_PASSCODE .env`. للتحديث: `sh deploy/backup.sh && git pull --ff-only && sh deploy/install.sh`. البيانات والأكواد الموجودة لا تتغير.

## النشر على Vercel

بديل للسيرفر: الباك والفرونت مشروعان منفصلان على Vercel، والداتا في PostgreSQL خارجية مثل Neon. على Vercel تُحفظ الجلسات ومحاولات الدخول في قاعدة البيانات، وتعمل عدة نسخ من التطبيق معًا بأمان. وضع Docker لا يتغير.

1. استورد هذا الريبو كمشروع جديد في Vercel. ملف `vercel.json` يحدد Express ومنطقة Frankfurt.
2. أضف متغيرات البيئة `INITIAL_ADMIN_NAME` و`INITIAL_ADMIN_PASSCODE` (كود جديد من 4 أرقام، لم يُنشر من قبل).
3. من Storage أنشئ قاعدة Neon في Frankfurt واربطها بالمشروع، وتأكد من وجود `DATABASE_URL`، ثم أعد النشر. الجداول وأول Admin يُنشآن تلقائيًا.
4. افتح `https://YOUR-BACKEND.vercel.app/api/health` وتأكد أن الحالة `ok`.
5. استورد ريبو [acpc2026](https://github.com/mosameh2002/acpc2026) كمشروع ثانٍ، وأضف `VITE_API_URL=https://YOUR-BACKEND.vercel.app` و`VITE_SYNC_SECONDS=10` قبل النشر. لينك هذا المشروع هو الذي يستخدمه الفريق.

استخدم لينك Production للباك، وليس لينك deployment مؤقتًا قد يطلب تسجيل دخول Vercel. اربط قاعدة البيانات ببيئة Production فقط حتى لا تعدّل نسخ Preview الداتا الحقيقية.

**الحدود المجانية:**

- **Vercel Hobby:** [مليون طلب شهريًا و10 GB نقل من الباك](https://vercel.com/docs/plans/hobby)، وعند تجاوز أي حد يتوقف المشروع حتى 30 يومًا. كل شاشة مفتوحة وظاهرة تعمل حوالي 360 طلبًا في الساعة (تحديث كل 10 ثوانٍ)، فالمليون تكفي حوالي 2,700 ساعة شاشة: مثلًا 150 شاشة × 18 ساعة، أو 100 شاشة × 27 ساعة. الموبايل المقفول لا يحسب. التحديث الذي لا يجد جديدًا يرجع في بضع بايتات، فحد الـ10 GB بعيد. تحديث كل ثانيتين يقسم المدة على 5.
- **Neon Free:** [100 ساعة compute شهريًا](https://neon.com/docs/introduction/plans) (حوالي 400 ساعة بالحجم الصغير). القاعدة تنام بعد 5 دقائق بدون استخدام وتصحو وحدها مع أول طلب، وأول طلب بعد النوم يأخذ حوالي ثانية زيادة. الاتصال الذي ينقطع وقت الصحيان أو إعادة التشغيل يُعاد تلقائيًا.
- الأحداث الأطول تحتاج خطة مدفوعة أو سيرفر Docker. إعادة محاولة إشعار Push فشل إرساله تحدث مع الطلب التالي من أي شاشة مفتوحة.

سكريبتات `deploy/` للنسخ الاحتياطي خاصة بـDocker؛ على Neon استخدم `pg_dump` مع رابط الاتصال المباشر.

## النشر اليدوي خطوة بخطوة

المطلوب: Docker Engine مع Compose **2.17 أو أحدث**، إنترنت لبناء الصور وإرسال Push، ودومين يشير للسيرفر. افتح 80 و443 للدومين. لا تفتح منفذ PostgreSQL للإنترنت.

```sh
git clone https://github.com/mosameh2002/ACPC26BE.git
cd ACPC26BE
docker run --rm -v "$PWD:/workspace" -w /workspace node:24-bookworm-slim node deploy/setup-env.mjs
sudo chown "$(id -u):$(id -g)" .env
chmod 600 .env
nano .env
```

الخطوة السابقة تولّد كلمة مرور قوية لقاعدة البيانات، وكلمة منفصلة لإدارتها، وكود Admin عشوائيًا من 4 أرقام. لا تعيد كتابة ملف `.env` بعد بدء التشغيل. عدّل `DOMAIN` إلى الدومين الحقيقي، و`INITIAL_ADMIN_NAME` للاسم المطلوب. كود الدخول موجود في `INITIAL_ADMIN_PASSCODE` داخل الملف الخاص. لا ترفعه إلى GitHub.

```sh
docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
curl --fail https://YOUR_DOMAIN/api/health
```

يسحب Docker نسخة محددة من ريبو الواجهة ويبنيها تلقائيًا. لا تحتاج ريبو تجميع أو submodules. Caddy يجهّز شهادة HTTPS تلقائيًا عند ضبط الدومين والمنافذ. تسجيل الدخول والإدارة تحت نفس الدومين.

للاختبار المحلي على السيرفر أو مع reverse proxy موجود:

```sh
docker compose up -d --build --wait
curl --fail http://127.0.0.1:8080/api/health
```

المنفذ 8080 مربوط بـlocalhost افتراضيًا. مع reverse proxy واحد موثوق اضبط `TRUST_PROXY=1` وامنع الوصول المباشر إلى التطبيق من الإنترنت. HTTPS مطلوب لإشعارات الأجهزة؛ لا تستخدم خادم Vite للإنتاج.

## نقل داتا قديمة (اختياري)

**الموصى به: ابدأ بداتا جديدة وتجاوز هذا القسم.** ملف `data.json` القديم يحتوي حسابات تجربة، وأكوادها منشورة في تاريخ هذا الريبو العام، بما فيها كود Admin. الاستيراد يحافظ على الأكواد كما هي، فلا تستورد هذا الملف على سيرفر الإنتاج. استخدم الخطوات التالية فقط لداتا حقيقية لم تُنشر أكوادها.

انسخ ملف `data.json` الخاص من الجهاز القديم إلى السيرفر بطريقة خاصة، وضعه داخل `backups/legacy-data.json`. احتفظ بنسخة أصلية. **قبل تشغيل app لأول مرة**:

```sh
docker compose build app
docker compose up -d db --wait
docker compose run --rm --no-deps -v "$PWD/backups/legacy-data.json:/import/data.json:ro" app node src/import-data.js /import/data.json
docker compose -f compose.yaml -f compose.https.yaml up -d --wait
```

الاستيراد يحافظ على IDs والأكواد والطلبات الموجودة، ويرفض الكتابة فوق قاعدة مهيأة أو أثناء تشغيل نسخة أخرى من التطبيق. لو بدأت قاعدة جديدة بالفعل، احتفظ بنسخة منها واستخدم قاعدة مستقلة فارغة للاستيراد؛ لا تحذف الـvolume لمحاولة إعادة الاستيراد. نقل الملف من JSON اختياري: النشر الجديد يبدأ بحساب Admin واحد بدون مستخدمين تجريبيين.

يوجد تاريخ قديم في Git احتوى بيانات وأكواد تجريبية. لا تعِد استخدام أي كود سبق نشره كبيانات إنتاج. تغيير `INITIAL_ADMIN_PASSCODE` في `.env` بعد التهيئة لا يغيّر كود حساب موجود، لأن التهيئة لا تستبدل المستخدمين.

## النسخ الاحتياطي والاسترجاع

```sh
sh deploy/backup.sh
```

يحفظ نسخة PostgreSQL متسقة بصلاحيات خاصة داخل `backups/` أثناء تشغيل النظام. تشمل المستخدمين والطلبات والتنبيهات ومفاتيح Push. احتفظ بنسخة مشفرة خارج السيرفر، وبملف `.env` في مكان خاص. الـvolume يحمي من تحديث الكود، لكنه ليس بديلًا للـbackup عند تعطل القرص.

يمكن لصاحب السيرفر تفعيل النسخ اليومي في cron بعد تعديل المسار:

```cron
@daily cd /srv/ACPC26BE && sh deploy/backup.sh >> /srv/ACPC26BE/backups/backup.log 2>&1
```

استرجاع نسخة **يستبدل البيانات الحالية**؛ خذ backup جديدًا أولًا. الأمر التالي يفحص الملف، يوقف التطبيق، ويسترجع داخل transaction واحدة، ثم يعيد تشغيله:

```sh
CONFIRM_RESTORE=acpc sh deploy/restore.sh /absolute/path/to/acpc-backup.dump
```

لو فشل الاسترجاع، تبقى البيانات السابقة كما هي وتظل app متوقفة للمراجعة. المستخدمون يسجلون الدخول مجددًا بعد إعادة تشغيل التطبيق. لا تنفذ `docker compose down -v` على سيرفر الإنتاج؛ `-v` يحذف البيانات.

## التحديث والتشخيص

```sh
sh deploy/backup.sh
git pull --ff-only
docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
docker compose ps
docker compose logs --tail=100 app
```

النسخة المحددة للواجهة موجودة في `compose.yaml` و`deploy/frontend.ref`؛ حدّثهما بنفس commit بعد نجاح الاختبارات. لا تغيّر كلمات مرور PostgreSQL في `.env` وحده بعد تهيئته: تغيير كلمة قاعدة موجودة يحتاج ALTER ROLE من مسؤول السيرفر.

التطبيق يستخدم اتصال PostgreSQL واحدًا وكتابات متسلسلة داخل transactions، مع تحديث الصفوف المتغيرة فقط. شغّل **نسخة app واحدة لكل قاعدة**؛ advisory lock يمنع تشغيل نسختين قد تفقدان تعديلات بعضهما. عند فقد الاتصال الدائم يعاد تشغيل app لاستعادة الحالة من القاعدة. لا تعدّل الجداول مباشرة أثناء تشغيله؛ استخدم Admin portal لإضافة وحذف الأفراد وتغيير التكليفات.

## الإشعارات

- Notifications داخل الموقع: قائمة شخصية وعدّاد غير المقروء وإمكانية Mark as read.
- MC Volunteer: التكليف والتغيير والإلغاء والطوارئ. Usher: تقدم طلباته وتعيين المتطوع والطوارئ. Admin: الطلبات الجديدة والتقدم والطوارئ من مسؤول آخر.
- Push يحتاج اختيار المستخدم **Enable notifications** والسماح في المتصفح. مفاتيح VAPID تتولّد مرة واحدة وتُحفظ في PostgreSQL؛ لا تحتاج Firebase project أو خدمة مدفوعة.
- iPhone/iPad: iOS/iPadOS 16.4+، افتح من Safari ثم Share → Add to Home Screen، وافتح الأيقونة وفعّل الإشعارات. راجع [متطلبات WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- Android والكمبيوتر: متصفح يدعم Web Push مع HTTPS. إعدادات النظام، وضع عدم الإزعاج وإيقاف المتصفح بالقوة قد تؤخر أو تمنع العرض.
- تسجيل الخروج يزيل ارتباط الجهاز بالحساب. إغلاق الموقع وحده يترك الاشتراك نشطًا. فتح الإشعار يعرض Notifications؛ إذا انتهت جلسة الدخول يلزم الدخول مجددًا.
- صندوق إرسال دائم يعيد محاولات الفشل المؤقت ويزيل الاشتراكات المنتهية. يحتفظ النظام بآخر 200 تنبيه لكل شخص ويعرض أحدث 50. التنبيهات القديمة التي تجاوزت ساعة لا تُرسل كـPush متأخر.

اختبارات المتصفح تحاكي السماح والمنع ودعم iPhone، واختبارات الإرسال تستخدم مزودًا وهميًا. اختبر وصول إشعار فعلي على iPhone وAndroid بعد النشر على الدومين؛ الاختبارات الآلية ليست إثباتًا لوصوله لجهاز فعلي.

## تطوير محلي بدون Docker

Node.js 24. ضع الريبوين في مجلدين متجاورين باسم `acpc-movement-backend` و`acpc-movement-frontend`.

```sh
npm ci
npm run preview
```

Preview على 3002 بملف `preview-data.json` محلي مستقل: Admin `3404`، MC `2613`، Usher `2984`. هذه أكواد للمعاينة فقط. ابنِ الواجهة أو شغّل Vite من مجلدها. `npm start` يستخدم PostgreSQL عند وجود `DATABASE_URL` أو `PGHOST` مع `PGDATABASE/PGUSER/PGPASSWORD`، وإلا يستخدم JSON عبر `DATA_FILE`. في الإنتاج يلزم مسار DATA_FILE صريح عند اختيار JSON، مع بيانات Admin عند إنشاء ملف جديد فقط.

```sh
npm test
```

اختبارات JSON تستخدم ملفات مؤقتة منفصلة. اختبار PostgreSQL يتطلب `TEST_DATABASE_URL` لحساب اختبار يستطيع إنشاء وحذف قواعد اختبار؛ لا توجهه إلى حساب إنتاج. GitHub Actions يختبر PostgreSQL الحقيقي، نقل JSON، التراجع عند الفشل، الإشعارات، الواجهة، أحجام الشاشات، وبناء Docker والنسخ الاحتياطي والاسترجاع واستمرار الأكواد بعد استبدال الحاويات.
