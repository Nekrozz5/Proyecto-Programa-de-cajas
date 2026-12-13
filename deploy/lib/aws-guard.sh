reject_exported_credentials() {
  if [[ -v AWS_ACCESS_KEY_ID || -v AWS_SECRET_ACCESS_KEY || -v AWS_SESSION_TOKEN ||
        -v AWS_SECURITY_TOKEN || -v AWS_ROLE_ARN || -v AWS_WEB_IDENTITY_TOKEN_FILE ]]; then
    printf '%s\n' 'Error: Hay credenciales AWS exportadas que pueden prevalecer sobre AWS_PROFILE; elimínalas del entorno antes de ejecutar el script.' >&2
    return 1
  fi
}
