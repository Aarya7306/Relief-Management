pipeline {
    agent any

    parameters {
        string(
            name: 'DOCKER_IMAGE',
            defaultValue: 'aaryashendaware/relief-management',
            description: 'Container image repository (override with your own Docker Hub repo before enabling push)'
        )
        booleanParam(
            name: 'PUBLISH_DOCKER_IMAGE',
            defaultValue: false,
            description: 'Push built Docker image to Docker Hub using Jenkins credential dockerhub-credentials (disabled by default)'
        )
        booleanParam(
            name: 'DEPLOY_TO_AWS_EC2',
            defaultValue: false,
            description: 'Deploy container to AWS EC2 via Systems Manager (disabled by default; also requires manual approval)'
        )
        string(
            name: 'EC2_INSTANCE_ID',
            defaultValue: '',
            description: 'Target EC2 instance ID (if blank, Stage 14 looks up VanguardOpsComputeStack output Ec2InstanceId)'
        )
        string(
            name: 'AWS_REGION',
            defaultValue: 'ap-south-1',
            description: 'AWS region for SSM deployment'
        )
        string(
            name: 'AWS_PROFILE',
            defaultValue: '',
            description: 'Optional AWS CLI profile (e.g. vanguard-sso for local SSO agents; leave blank for IAM role/OIDC)'
        )
        string(
            name: 'JWT_SECRET_SSM_PARAM',
            defaultValue: '/vanguard-ops/prod/jwt-secret',
            description: 'SSM Parameter Store SecureString name holding production JWT_SECRET for EC2'
        )
    }

    environment {
        APP_NAME = 'vanguard-ops'
        PORT = '5000'
        DATA_DIR = './server/data'
    }

    options {
        timeout(time: 20, unit: 'MINUTES')
        buildDiscarder(logRotator(numToKeepStr: '10'))
        ansiColor('xterm')
        disableConcurrentBuilds()
    }

    stages {
        stage('Checkout SCM') {
            steps {
                echo "=========================================================="
                echo " Stage 1: Checking out repository from GitHub"
                echo "=========================================================="
                checkout scm
                sh 'git log -1 --pretty=format:"Commit: %h - %s by %an (%cr)"'
                script {
                    env.GIT_SHORT_SHA = sh(script: 'git rev-parse --short HEAD', returnStdout: true).trim()
                    env.IMAGE_TAG = "${env.BUILD_NUMBER}-${env.GIT_SHORT_SHA}"
                }
            }
        }

        stage('Environment Check') {
            steps {
                echo "=========================================================="
                echo " Stage 2: Verifying Runtime Tools Environment"
                echo "=========================================================="
                sh 'node --version'
                sh 'npm --version'
                sh 'git --version'
                sh 'docker --version || echo "Docker CLI available"'
            }
        }

        stage('Install Dependencies') {
            steps {
                echo "=========================================================="
                echo " Stage 3: Installing Server and Client Dependencies"
                echo "=========================================================="
                dir('server') {
                    sh 'npm ci'
                }
                dir('client') {
                    sh 'npm ci'
                }
            }
        }

        stage('Automated Unit & API Testing') {
            steps {
                echo "=========================================================="
                echo " Stage 4: Executing Automated Test Suite (Jira Verification)"
                echo "=========================================================="
                dir('server') {
                    sh 'npm test'
                }
            }
        }

        stage('Build Frontend Assets') {
            steps {
                echo "=========================================================="
                echo " Stage 5: Compiling Production Frontend (Vite + Tailwind)"
                echo "=========================================================="
                dir('client') {
                    sh 'npm run build'
                }
            }
        }

        stage('Build Docker Image') {
            steps {
                echo "=========================================================="
                echo " Stage 6: Building Multi-Stage Docker Image"
                echo "=========================================================="
                sh """
                    docker build \
                      -t ${params.DOCKER_IMAGE}:${env.IMAGE_TAG} \
                      -t ${params.DOCKER_IMAGE}:${BUILD_NUMBER} \
                      -t ${params.DOCKER_IMAGE}:latest .
                """
            }
        }

        stage('CDK Install Dependencies') {
            steps {
                echo "=========================================================="
                echo " Stage 7: Installing AWS CDK Dependencies (Offline CI)"
                echo "=========================================================="
                dir('infrastructure/cdk') {
                    sh 'npm ci'
                }
            }
        }

        stage('CDK TypeScript Compilation') {
            steps {
                echo "=========================================================="
                echo " Stage 8: Compiling AWS CDK TypeScript Stacks"
                echo "=========================================================="
                dir('infrastructure/cdk') {
                    sh 'npm run build'
                }
            }
        }

        stage('CDK Synthesis Validation') {
            steps {
                echo "=========================================================="
                echo " Stage 9: Synthesizing CloudFormation Templates (cdk synth)"
                echo "=========================================================="
                dir('infrastructure/cdk') {
                    sh 'npx cdk synth --quiet'
                }
            }
        }

        stage('CDK Unit Tests') {
            steps {
                echo "=========================================================="
                echo " Stage 10: Executing AWS CDK Infrastructure Unit Tests"
                echo "=========================================================="
                dir('infrastructure/cdk') {
                    sh 'npm test'
                }
            }
        }

        stage('Container Smoke & Health Test') {
            steps {
                echo "=========================================================="
                echo " Stage 11: Testing Docker Container & Healthcheck Probe"
                echo "=========================================================="
                withCredentials([string(credentialsId: 'vanguard-ops-jwt-secret', variable: 'JWT_SECRET')]) {
                    sh """
                        docker rm -f ${APP_NAME}-smoke-test 2>/dev/null || true
                        docker run -d --name ${APP_NAME}-smoke-test -e JWT_SECRET -p 5098:5000 ${params.DOCKER_IMAGE}:${env.IMAGE_TAG}
                        sleep 5
                        curl -fsS http://localhost:5098/api/health || curl -fsS http://127.0.0.1:5098/api/health
                        docker stop ${APP_NAME}-smoke-test
                        docker rm ${APP_NAME}-smoke-test
                    """
                }
            }
        }

        stage('Deploy Application (Local Compose)') {
            steps {
                echo "=========================================================="
                echo " Stage 12: Deploying Locally with Docker Compose (No AWS Deploy)"
                echo "=========================================================="
                withCredentials([string(credentialsId: 'vanguard-ops-jwt-secret', variable: 'JWT_SECRET')]) {
                    sh """
                        docker compose down || true
                        docker compose up -d --build
                        sleep 5
                        curl -fsS http://localhost:5000/api/health || curl -fsS http://127.0.0.1:5000/api/health
                        echo "Application deployed locally at http://localhost:5000"
                    """
                }
            }
        }

        stage('Push Docker Image to Registry (Optional)') {
            when {
                expression { return params.PUBLISH_DOCKER_IMAGE == true }
            }
            steps {
                echo "=========================================================="
                echo " Stage 13: Pushing Docker Image via Jenkins Credentials"
                echo "=========================================================="
                withCredentials([usernamePassword(
                    credentialsId: 'dockerhub-credentials',
                    usernameVariable: 'DOCKERHUB_USER',
                    passwordVariable: 'DOCKERHUB_PASS'
                )]) {
                    withEnv([
                        "DOCKER_IMAGE=${params.DOCKER_IMAGE}",
                        "IMAGE_TAG=${env.IMAGE_TAG}",
                    ]) {
                        sh '''
                            set -euo pipefail
                            set +x
                            printf '%s' "$DOCKERHUB_PASS" | docker login --username "$DOCKERHUB_USER" --password-stdin
                            trap 'docker logout || true' EXIT
                            docker push "${DOCKER_IMAGE}:${IMAGE_TAG}"
                            docker push "${DOCKER_IMAGE}:${BUILD_NUMBER}"
                            docker push "${DOCKER_IMAGE}:latest"
                        '''
                    }
                }
            }
        }

        stage('Deploy to AWS EC2 (SSM - Manual Approval)') {
            when {
                beforeInput true
                expression { return params.DEPLOY_TO_AWS_EC2 == true }
            }
            options {
                timeout(time: 10, unit: 'MINUTES')
            }
            input {
                message 'Approve production deployment to AWS EC2 via Systems Manager?'
                ok 'Deploy to EC2'
            }
            steps {
                echo "=========================================================="
                echo " Stage 14: Deploying Container to AWS EC2 via AWS SSM"
                echo "=========================================================="
                script {
                    if (!params.JWT_SECRET_SSM_PARAM?.trim()) {
                        error('JWT_SECRET_SSM_PARAM parameter is required when DEPLOY_TO_AWS_EC2 is enabled.')
                    }
                }
                withEnv([
                    "TARGET_IMAGE=${params.DOCKER_IMAGE}:${env.IMAGE_TAG}",
                    "AWS_REGION=${params.AWS_REGION}",
                    "AWS_PROFILE_PARAM=${params.AWS_PROFILE?.trim() ?: ''}",
                    "EC2_INSTANCE_ID=${params.EC2_INSTANCE_ID?.trim() ?: ''}",
                    "JWT_SECRET_SSM_PARAM=${params.JWT_SECRET_SSM_PARAM.trim()}",
                    "IMAGE_TAG=${env.IMAGE_TAG}",
                ]) {
                    sh '''
                        set -euo pipefail
                        set +x
                        aws --version >/dev/null
                        node --version >/dev/null

                        AWS_PROFILE_ARGS=""
                        if [ -n "${AWS_PROFILE_PARAM}" ]; then
                          AWS_PROFILE_ARGS="--profile ${AWS_PROFILE_PARAM}"
                        fi

                        INSTANCE_ID="${EC2_INSTANCE_ID}"
                        if [ -z "${INSTANCE_ID}" ]; then
                          INSTANCE_ID=$(aws cloudformation describe-stacks \
                            ${AWS_PROFILE_ARGS} \
                            --region "${AWS_REGION}" \
                            --stack-name VanguardOpsComputeStack \
                            --query "Stacks[0].Outputs[?OutputKey=='Ec2InstanceId'].OutputValue | [0]" \
                            --output text 2>/dev/null || true)
                        fi
                        if [ -z "${INSTANCE_ID}" ] || [ "${INSTANCE_ID}" = "None" ]; then
                          echo "ERROR: EC2_INSTANCE_ID was not provided and could not be retrieved from VanguardOpsComputeStack."
                          exit 1
                        fi

                        REMOTE_COMMANDS=$(cat <<EOF
set -euo pipefail
set +x
umask 077

TARGET_IMAGE="${TARGET_IMAGE}"
CONTAINER_NAME="vanguard-ops"
PREV_CONTAINER="vanguard-ops-prev"

# Fetch JWT_SECRET directly on EC2 from SSM Parameter Store SecureString (never logged or passed in SSM command text)
JWT_VAL=\$(aws ssm get-parameter --region "${AWS_REGION}" --name "${JWT_SECRET_SSM_PARAM}" --with-decryption --query 'Parameter.Value' --output text)
if [ -z "\$JWT_VAL" ]; then
  echo "ERROR: Empty JWT_SECRET returned from SSM parameter ${JWT_SECRET_SSM_PARAM}"
  exit 1
fi

printf 'JWT_SECRET=%s\\n' "\$JWT_VAL" > /opt/vanguard-ops/app.env
chmod 600 /opt/vanguard-ops/app.env
unset JWT_VAL

docker pull "\$TARGET_IMAGE"

docker rm -f "\$PREV_CONTAINER" >/dev/null 2>&1 || true
if docker inspect "\$CONTAINER_NAME" >/dev/null 2>&1; then
  docker stop "\$CONTAINER_NAME" >/dev/null 2>&1 || true
  docker rename "\$CONTAINER_NAME" "\$PREV_CONTAINER"
fi

docker run -d \\
  --name "\$CONTAINER_NAME" \\
  --restart unless-stopped \\
  -p 127.0.0.1:5000:5000 \\
  --env-file /opt/vanguard-ops/aws-runtime.env \\
  --env-file /opt/vanguard-ops/app.env \\
  -v vanguard_relief_data:/app/data \\
  --read-only \\
  --tmpfs /tmp \\
  --security-opt no-new-privileges:true \\
  --cap-drop ALL \\
  "\$TARGET_IMAGE"

for i in \$(seq 1 12); do
  if curl -fsS http://127.0.0.1:5000/api/health >/dev/null && curl -fsS http://127.0.0.1/api/health >/dev/null; then
    docker rm -f "\$PREV_CONTAINER" >/dev/null 2>&1 || true
    echo "EC2 health check passed via both 127.0.0.1:5000 and Nginx port 80."
    exit 0
  fi
  sleep 5
done

echo "ERROR: EC2 health check failed after 60s; rolling back if previous container exists."
docker logs --tail 30 "\$CONTAINER_NAME" || true
docker rm -f "\$CONTAINER_NAME" >/dev/null 2>&1 || true
if docker inspect "\$PREV_CONTAINER" >/dev/null 2>&1; then
  docker rename "\$PREV_CONTAINER" "\$CONTAINER_NAME"
  docker start "\$CONTAINER_NAME" >/dev/null
  echo "Rolled back to previous container."
fi
exit 1
EOF
)

                        PARAMS_JSON=$(printf '%s' "$REMOTE_COMMANDS" | node -e "const fs=require('fs'); process.stdout.write(JSON.stringify({commands:[fs.readFileSync(0,'utf8')]}));")
                        COMMAND_ID=$(aws ssm send-command \
                          ${AWS_PROFILE_ARGS} \
                          --region "${AWS_REGION}" \
                          --instance-ids "${INSTANCE_ID}" \
                          --document-name "AWS-RunShellScript" \
                          --timeout-seconds 300 \
                          --comment "Vanguard Ops deploy ${IMAGE_TAG}" \
                          --parameters "$PARAMS_JSON" \
                          --query 'Command.CommandId' \
                          --output text)

                        echo "Sent SSM command: ${COMMAND_ID}"
                        aws ssm wait command-executed \
                          ${AWS_PROFILE_ARGS} \
                          --region "${AWS_REGION}" \
                          --command-id "${COMMAND_ID}" \
                          --instance-id "${INSTANCE_ID}" || true

                        STATUS=$(aws ssm get-command-invocation \
                          ${AWS_PROFILE_ARGS} \
                          --region "${AWS_REGION}" \
                          --command-id "${COMMAND_ID}" \
                          --instance-id "${INSTANCE_ID}" \
                          --query 'Status' \
                          --output text)

                        aws ssm get-command-invocation \
                          ${AWS_PROFILE_ARGS} \
                          --region "${AWS_REGION}" \
                          --command-id "${COMMAND_ID}" \
                          --instance-id "${INSTANCE_ID}" \
                          --query 'StandardOutputContent' \
                          --output text

                        if [ "$STATUS" != "Success" ]; then
                          echo "SSM deployment status: ${STATUS}" >&2
                          aws ssm get-command-invocation \
                            ${AWS_PROFILE_ARGS} \
                            --region "${AWS_REGION}" \
                            --command-id "${COMMAND_ID}" \
                            --instance-id "${INSTANCE_ID}" \
                            --query 'StandardErrorContent' \
                            --output text >&2
                          exit 1
                        fi
                    '''
                }
            }
        }
    }

    post {
        always {
            echo "Pipeline run completed. Cleaning up ephemeral workspaces..."
            sh "docker rm -f ${APP_NAME}-smoke-test 2>/dev/null || true"
        }
        success {
            echo "=========================================================="
            echo " BUILD SUCCESS: All Jira Acceptance Criteria & Tests Passed!"
            echo " Vanguard Ops Relief Management Platform Ready!"
            echo "=========================================================="
        }
        failure {
            echo "=========================================================="
            echo " BUILD FAILED: Check the console output above for error logs."
            echo "=========================================================="
        }
    }
}
