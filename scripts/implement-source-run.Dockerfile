FROM node:26.13.1
RUN npm install --global --ignore-scripts pnpm@12.26.0
ENV PNPM_HOME=/opt/pnpm
ENV PATH=/opt/pnpm/bin:$PATH
RUN mkdir -p /opt/pnpm/bin \
    && pnpm add --global --ignore-scripts --config.minimum-release-age=0 playwright@1.65.2 \
    && playwright install-deps chromium firefox webkit
