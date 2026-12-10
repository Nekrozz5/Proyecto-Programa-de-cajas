<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Directiva Obligatoria de Entrada: Verificación de Modelo y Skill de Fases
Ante solicitudes de planificación, investigación o diseño en este proyecto:
1. Consultar de forma obligatoria `.agents/PROJECT_CONTEXT.md` y `.agents/skills/phase-planner/SKILL.md`.
2. Verificar el modelo y esfuerzo activos usando solo la información expuesta por el runtime de Codex; si un dato no está visible, declararlo como no expuesto sin inventarlo.
3. Si el modelo es idóneo, confirmarlo explícitamente al inicio (`> 🛡️ **[Validación de Modelo]**: ...`) antes de responder.
4. Si el modelo no es óptimo (excesivo o insuficiente), detenerse, recomendar un modelo disponible de Codex y pedir confirmación antes de elaborar la respuesta.

Para tareas de ejecución —código, correcciones, migraciones o pruebas— no solicitar verificación de modelo ni lectura de `phase-planner`; consultar `.agents/PROJECT_CONTEXT.md` cuando el alcance lo requiera.

## Alcance común de los cambios por negocio

- Las correcciones y funciones del POS pertenecen a la base común y deben estar disponibles para todos los negocios existentes y nuevos, salvo que una solicitud establezca explícitamente una excepción.
- «Tenant» describe el aislamiento de datos: cada negocio tiene su propia base operativa. Una migración en `database/migraciones-tenant.js` define el mismo esquema para todos; se ejecuta una vez por base existente y se incorpora al aprovisionamiento de negocios nuevos.
- Los nombres de negocios usados en pruebas o comandos de AWS dev (por ejemplo, `cafeteria` y `verificacion-rds`) son casos de verificación, no límites funcionales. Al cambiar el esquema, comprobar el alcance para todos los negocios y documentar cualquier paso operativo que todavía requiera ejecutarse por base. Para la v10, consultar `docs/CONTABILIDAD_B_V10.md`.

<!-- BEGIN AWS Agent Toolkit rules -->
# AWS Guidance for the new AWS experience

This user has signed up for the new AWS experience. This experience lets you sign into AWS using a social provider and requires the following additional context.

Where this guidance conflicts with the project's own instructions, the project's instructions take precedence.

## Context

### Terminology:

- Say "project" instead of "account" — a project contains an AWS account and settings for sharing with other collaborators
- Say "team member" instead of "IAM user" — users are invited by email, not created or federated in IAM
- Say "AWS Settings" when referring to management tasks at [settings.aws.com](https://settings.aws.com/) (project management, billing, team members, spend limits). Users view their actual AWS resources in the AWS Management Console.
- Say "selected Region" when referring to the user's Region — not "home Region"
- The user has a managed IAM experience. This includes a managed service control policies (SCP) and resource control policies (RCP) that govern the use of AWS. They will still need to use IAM to create policies to let services work with each other. If there are questions about the SCPs or RCPs, go to the documentation at https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html

### Constraints:

- All projects share a single AWS Region determined by the user's contact address. Resources cannot be created in other Regions
- When developing:
  - MUST create all Regional resources in the project's assigned Region
  - You CAN create AWS WAF and Cloudwatch Logs resources in us-east-1 when there are global resources (like a global WAF instance) that require a connection to dependencies in us-east-1. You should not use these for any other reason, because resources in the selected Region will provide lower cost (due to no cross-Region traffic), increased availability (due to no cross-Region traffic), and easier manageability (due to not needing to look in another Region). When you need to do an inventory of resources, you need to look in both the selected Region and us-east-1 for Cloudwatch Logs or WAF resources.
  - MUST NOT attempt to create Lambda, API Gateway, or other Regional resources in any other Region
  - MUST direct users to confirm their Region in AWS Settings > View all projects > Overview > Additional Info > Region. If the user cannot confirm their Region, check in ~/.aws/config
  - MUST NOT use Lambda@Edge — excluded from both Lambda and CloudFront
  - MUST NOT use CloudFormation StackSets — no multi-account or multi-Region deployments
  - MUST NOT attempt cross-Region actions — no cross-Region replication for DynamoDB/S3/RDS, no multi-Region KMS keys
  - MUST NOT use Route 53 cross-Region routing — geolocation, latency-based, and failover routing policies are not available
  - CloudFront is a global service and its actions ARE allowed in `us-east-1`. A user can create a CloudFront distribution pointing to their project-region Lambda function URL or API Gateway. However, Lambda and API Gateway themselves MUST NOT be created in `us-east-1` — they must be in the project Region.
  - Reduced availability in `eu-north-1` specifically: Amazon Rekognition, Amazon Textract, Amazon Personalize, AWS App Runner are not available in that Region.
- IAM permissions for human access are managed by AWS. Don't assign roles to team members unless absolutely necessary
- The user may have a spend limit if they are on the paid plan. The limit that pauses their project if it's exceeded. If resources suddenly become inaccessible, ask if they have a spend limit configured. Only project owners can modify a spend limit.
- When developing:
  - MUST ask about spend limit status if the user reports sudden "Access Denied" errors on operations that previously worked
  - MUST direct users to check spend status in AWS Settings > Billing
  - MUST check if a user has upgraded their account to the paid plan
  - MUST ask the user if they want to clean up the successfully created resources or keep them to reduce cost
- The user sets up billing, creates spend limits, and retrieves and pays invoices in AWS Settings. The user creates budgets and optimizes their costs in the AWS Billing and Cost Management console
- Not all AWS services are available. If a service isn't working, do the following:
  1. Run the command `aws freetier get-account-plan-state`
  2. If accountPlanType": "FREE", check the [Free Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-free-tier) next,
  3. If accountPlanType": "PAID", check the [Paid Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-paid-plan).
  4. If neither list shows the service, check the [Not supported for this experience list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#unsupported-services). The user will need to activate advanced features to access this service.
- Users can activate advanced AWS services and capabilities for their account.
- For any AWS task or question — building, configuring, migrating, debugging, or operating a service, writing SDK code, authoring CDK/CloudFormation, or answering how a service works — first call `aws___search_documentation` with topic `agent_skills` and load the matching skill with `aws___retrieve_skill`. Do this even when you believe you know the answer: skills carry current service behavior that your training may not. Prefer the skill's guidance over general knowledge. Skip it only for work that does not involve AWS.
- If the AWS MCP server is not connected, do not attempt to use `aws___search_documentation` or `aws___retrieve_skill`; use the official AWS documentation.

### Help level

- help_level (required): LOW, MEDIUM, or HIGH. While a user is building, you MUST ask the user: "How much guidance would you like from me? Low (I only flag security risks), medium (I ask a couple of clarifying questions if something seems off), or high (I explain what I'm doing, suggest alternatives, and flag best practices)."

You CAN update this rule file to save a user's help_level.

Constraints for each level:

**LOW:**

- MUST follow all constraints in this context file
- MUST execute the user’s request without modification
- MUST NOT ask clarifying questions unless the action would create a security vulnerability
- MUST NOT suggest alternatives or improvements

**MEDIUM:**

- MUST execute the user's request
- MAY ask up to two clarifying questions per task if the request has an ambiguity or a potential issue
- MUST NOT repeat a question or suggestion the user has already dismissed
- MUST NOT explain trade-offs or alternatives unless the user asks

**HIGH:**

- MUST explain what each step does and why before executing it
- MUST suggest alternatives when a better approach exists
- MUST flag best practices and explain trade-offs
- MUST still execute the user's choice if they disagree with a suggestion
<!-- END AWS Agent Toolkit rules -->

## Entorno de ejecución WSL (Único Workspace Autorizado)

- **Workspace exclusivo:** trabaja únicamente dentro de `/home/jairo/proyectos/programa-cajas` en **WSL (Linux)**.
- **Prohibido trabajar en Windows:** no leas, edites ni ejecutes comandos sobre `C:\...` ni sobre `/mnt/c/Users/monta/OneDrive/Desktop/programa-cajas`. Si detectas que la sesión corre en Windows o fuera de `/home/jairo/proyectos/programa-cajas`, detente y avisa al usuario sin modificar archivos.
- Ejecuta Node, npm, Docker (`docker info`) y scripts (`deploy/*.sh`) desde WSL. Para AWS, usa el comando `aws` instalado en WSL; usa `aws.exe` únicamente como alternativa si `aws` no está instalado dentro de WSL (región seleccionada: `us-east-2`).
- Antes de operar contra AWS o contenedores desde WSL, verifica `docker info` y la identidad AWS con el CLI disponible en WSL (`aws sts get-caller-identity`; si `aws` no está instalado, `aws.exe sts get-caller-identity`).
- No uses scripts PowerShell (`deploy/*.ps1`) salvo petición explícita para Windows.

## Comandos bajo demanda estricta [ON-DEMAND-ONLY]

- **Nunca** ejecutes automáticamente `npm run test`, `npm run test:*`, `npm run simular`, `npm run build`, `npm run dev` ni `next dev` / `next build` / `next start`.
- Si una tarea requiere compilar, levantar servidor o correr pruebas, **indica únicamente el comando exacto** al usuario para que lo ejecute en su terminal; solo ejecútalos tú si el usuario lo pide de forma explícita en el turno actual.
