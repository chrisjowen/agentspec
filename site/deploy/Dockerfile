# The crewcompose site: the prebuilt static dist/ served by unprivileged nginx on :8080.
# Built by deploy/scripts/deploy.sh with site/ as the context; site/.dockerignore lets only
# dist/ and deploy/nginx.conf in, so no source reaches the image.
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY dist /usr/share/nginx/html
EXPOSE 8080
