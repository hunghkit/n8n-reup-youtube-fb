import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'node:path';
import { AppModule } from './app.module';
import { TunnelService } from './tunnel/tunnel.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useStaticAssets(join(__dirname, 'public'));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  const addr = app.getHttpServer().address();
  const boundPort =
    addr && typeof addr === 'object' && 'port' in addr
      ? (addr as { port: number }).port
      : port;
  await app.get(TunnelService).afterListen(boundPort);
}
void bootstrap();
