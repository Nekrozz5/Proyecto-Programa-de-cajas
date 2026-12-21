/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ['bcryptjs', 'exceljs', 'nodemailer'],
  // El ingreso conserva Host. Las acciones no admiten excepciones entre subdominios.
  skipTrailingSlashRedirect: true,
  async headers() {
    return [
      {
        // Encabezados de seguridad para toda la aplicación
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }
        ],
      },
      {
        // Evitar que el navegador almacene en caché las páginas HTML y paneles tras actualizaciones
        source: '/((?!_next/static|_next/image|icons|favicon.ico).*)',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Pragma', value: 'no-cache' },
          { key: 'Expires', value: '0' }
        ],
      },
    ];
  },
  ...(process.env.NEXT_STANDALONE === 'true' ? { output: 'standalone' } : {}),
};

module.exports = nextConfig;
