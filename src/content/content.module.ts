import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ContentController } from './content.controller';
import { ContentPost, ContentPostSchema, ContentSettings, ContentSettingsSchema } from './content.schemas';
import { ContentService } from './content.service';

@Module({
  imports: [MongooseModule.forFeature([{ name: ContentPost.name, schema: ContentPostSchema }, { name: ContentSettings.name, schema: ContentSettingsSchema }])],
  controllers: [ContentController],
  providers: [ContentService],
})
export class ContentModule {}
