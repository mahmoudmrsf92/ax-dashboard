# عملاء AX

داشبورد مستقل على GitHub Pages يعرض عملاء AX مباشرة من Microsoft Dynamics 365 Finance & Operations (OData)، من غير إكسيل ومن غير Google Drive.

- **تبويب واحد بس: العملاء.** كل العملاء من AX (CustomersV3) — رقم العميل، الاسم، المجموعة، شروط الدفع، العملة، الحالة، العنوان/التليفون — مع بحث بالاسم/الرقم، وترتيب بالاسم أو برقم العميل، وعدد العملاء، وتصدير إكسيل. من غير فلتر تاريخ (بيانات أساسية).

## مديونية العملاء

كل عميل له عمود **المديونية** في الجدول، وكارتين فوق الجدول: **إجمالي مديونية العملاء** و**عدد العملاء المدينين**، وترتيب **الأعلى مديونية**.

**الحساب:** المديونية = إجمالي الفواتير − إجمالي التحصيلات، من `CustTrans` في AX (مش من أوامر البيع — الحركات المرحّلة بس اللي بتتحسب). الفواتير والتحصيلات ليهم إشارتين عكس بعض في `AmountMST`، فالمجموع الموقّع هو اللي بيحدد الرصيد. صفوف ما قبل 2026 في `CustTrans` هي **أرصدة افتتاحية وتدخل في المديونية** — المحدّث بيجيبها في تمريرة تانية من غير فلتر تاريخ ويدمجها من غير تكرار. رصيد سالب يعني العميل دافع زيادة (رصيد دائن له)، وبيظهر بالأحمر. لو مصدر `CustTrans` مش متاح، المديونية بتظهر «—» (مش صفر) وبيانات العملاء الأساسية بتنشر عادي.

**المصدر (بيتجرب بالترتيب، أول واحد يرجّع صفوف صالحة يكسب):** `CustTransBiEntity` (المجموعة `CustTransBiEntities` — كيان BI للقراءة فقط لحركات العملاء)، ثم `CustVendTrans`، ثم `CustTransCDREntity`، ثم `CustTransEntity`، ثم `BusinessDocumentCustTransEntity`، ثم `CustomerInvoiceTransactions` / `CustInvoiceJour` للمراجعة. الحقول: `AccountNum, TransDate, TransType, AmountCur, AmountMST, Invoice, Voucher, DueDate, SettleAmountMST, Closed, CurrencyCode`. أنواع الحركة بنفس `LedgerTransType` بتاع `VendTrans`: فاتورة = 2 Sales / 8 Cust، تحصيل = 15 Payment / 24 Settlement / 19 BillOfExchange، خصم/إلغاء = 27 CashDiscount / 35 WriteOff. المحدّث بيحتفظ بكل حركة في `custTransRows` (توقيع `AmountMST` زي ما AX خزّنه، من غير اختراع إشارة) وبيسجّل مصدره في `custTransSource`.

## عدد الشركات

كارت **عدد الشركات** فوق جدول العملاء، وتحته سطر بيسرد كل شركة (الكود — الاسم). المحدّث بيجيب قائمة الشركات من AX مع العملاء في نفس التشغيلة.

**المصدر (بيتجرب بالترتيب، أول واحد يرجّع صفوف صالحة يكسب):** `CompaniesV2` (كيان "Legal entities" القياسي — تحته جدول `CompanyInfo`، وكود الشركة هو `DataArea` الأربع حروف، زي USMF)، ثم `Companies`، ثم `CompanyInfoCDREntities` (كيان قراءة فقط موثّق لنفس الجدول: الحقل المفتاح `DataArea` "Company ID of the legal entity" والاسم `Name` الإلزامي)، ثم `LegalEntities`. الحقول: `DataArea,Name` أولاً، ثم `Name` بس، ثم من غير `$select`. ملحوظة: `DataAreaId` (بـ "Id") بيعمل 400 في الـ `$select` على الكيانات التانية — أما `DataArea` (من غير "Id") فهو اسم الحقل الموثّق هنا، ولو عمل 400 على `CompaniesV2` المحدّث بيقع على البديل تلقائياً. الشركات بيانات عامة (مش أسرار)، فأسماؤها وأكوادها بتتسجّل في لوج التشغيلة عادي.

**ليه مفيش تقسيم عملاء حسب الشركة؟** لأن `DataAreaId` مش قابل للاختيار في `CustomersV3` (بيعمل 400 — حقل نظام)، فصفوف العملاء نفسها مش شايلة الشركة بتاعتها. العدد والأسماء صح، والتقسيم محتاج كيان عملاء مخصّص يكشف `DataAreaId` أو يرجّع العملاء شركة شركة — لو اتعمل، المحدّث يتعدّل بسهولة. لو مصدر الشركات مش متاح، الكارت بيظهر «—» والعملاء بينشروا عادي (partial).

## العملاء بس — باقي التبويبات اتشالت

بأمر محمود «شيل باقي التبويبات دلوقتي»: التبويبات اللي كانت موجودة (الرئيسية، المبيعات والربحية، المشتريات، المخزون، مقارنة بالشهور، كشوف الموردين، مبيعات السنين) **اتشالت من الصفحة خالص** — مش متوقفة مؤقتاً بس. المحدّث لسه في وضع العملاء بس (`CUSTOMERS_ONLY = true` في أول `scripts/update-from-ax.mjs`) وبيجيب داتا العملاء بس.

**الاسترجاع لاحقًا:** كود التبويبات اللي اتشالت موجود في تاريخ git للريبو — الكوميتات اللي قبل كوميت الحذف (ومنها النسخة اللي فيها الـ 8 تبويبات). لاسترجاعها: رجّع `index.html` و`scripts/update-from-ax.mjs` من كوميت قبل الحذف، وغيّر `CUSTOMERS_ONLY` لـ `false`، وشغّل «Update AX snapshot» تاني. صندوق `HIST_BOX` (بيانات المبيعات قبل 2026) اتشال هو كمان من `index.html` مع تبويب مبيعات السنين — وهو موجود في نفس الكوميتات القديمة وفي ريبو `sales-dashboard`، فمش هيضيع.

**حقول العملاء (متأكدة من Microsoft Learn — Customers V3 entity، المجموعة `CustomersV3`):** `CustomerAccount` (المفتاح)، `OrganizationName` (اسم المنظمة — في Customer definitions اسمه `NAME`)، `CustomerGroupId`، `SaleCurrencyCode` (مكتوبة Sale- مش Sales-)، `PaymentTerms`، `PaymentMethod`، `PartyType`، `PersonFirstName`/`PersonLastName`، `AddressCity`، `AddressCountryRegionId`، `AddressDescription`. من غير `DataAreaId` في الـ `$select` (بتعمل 400 — حقل نظام مش قابل للاختيار). **مفيش حقل Status/Blocked ولا تليفون صريح على CustomersV3** — الحالة بتعرض `PartyType` (Organization/Person)، والعنوان/التليفون بيعرض `AddressDescription` أو المدينة/المحافظة/الدولة. المحدّث بيجرّب المجموعات بالترتيب `CustomersV3` ثم `Customers` ثم `CustomersV2`، و`$select` الكامل ثم `CustomerAccount,OrganizationName` ثم من غير `$select` — ولو العملاء فشلوا خالص التشغيلة بتفشل بصوت عالي بدل ما تنشر سناب فاضية.

ملحوظة: أثناء بناء تبويب العملاء اتصلح خطأ كان في الكود القديم — `viewCustomers()` كانت بتنادي `$("view")` من غير `#`، فكانت هتقع لما تتعرض؛ بقت `$("#view")` دلوقتي.

## الدخول والتشفير

نفس طريقة الداشبوردات التانية: الدخول بباسوورد، والبيانات مشفرة (PBKDF2 بعدد 310000 + AES-GCM، مع ضغط gzip قبل التشفير) ولا توجد بيانات نصية مكشوفة في الريبو. ملف `snap.json` بصيغة `{s, n: 310000, i, c}`.

## التحديث التلقائي

مهمة GitHub Actions «Update AX snapshot» بتشتغل كل 10 دقائق (جدول `3,13,23,33,43,53`)، وعمليًا تشغيل GitHub المجدول بيكون كل ساعة تقريبًا. السكربت `scripts/update-from-ax.mjs` (Node بدون أي مكتبات خارجية) بيجيب توكن من Microsoft ببيانات التطبيق، ويقرا العملاء بس من `CustomersV3` ومديونيتهم من `CustTrans` وقائمة الشركات من `CompaniesV2`، ويجمّعها وينشر `snap.json` المشفرة و`updater-status.json`. الصفحة المفتوحة بتفحص `snap.json` كل دقيقة وتتحدث لوحدها من غير ما تحتاج تحديث يدوي.

## GitHub Secrets المطلوبة

قبل أول تشغيل، حط الـ Secrets دي في الريبو (Settings → Secrets and variables → Actions) — أسماء بس، من غير ما تكتب أي قيمة هنا أو في أي ملف:

- `AX_TENANT_ID`
- `AX_CLIENT_ID`
- `AX_CLIENT_SECRET`
- `AX_SERVER` — رابط بيئة AX الخاص بك (يُحفظ كـ Secret، ولا يُكتب في أي ملف)
- `DASHBOARD_PASSWORD` — باسوورد المشاهدة، نفس باسوورد الداشبوردات التانية

## أول تشغيل

1. أنشئ الريبو `ax-dashboard` وفعّل GitHub Pages (Deploy from a branch، main، / root).
2. حط الـ 5 Secrets اللي فوق.
3. شغّل «Update AX snapshot» يدويًا مرة واحدة من Actions → Run workflow.
4. أول تشغيل ناجح بيستبدل ملف `snap.json` المؤقت بالنسخة المشفرة من AX، وبعدها الداشبورد يفتح بالباسوورد.

الرابط بعد تفعيل Pages: https://mahmoudmrsf92.github.io/ax-dashboard/

## التصدير

زرار «تصدير إكسيل» بينزّل جدول العملاء الحالي كملف xlsx من المتصفح.
