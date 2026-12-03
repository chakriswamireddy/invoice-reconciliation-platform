FROM nginx:alpine
COPY deploy/render-relay.conf.template /etc/nginx/templates/default.conf.template
