import { Controller, UseGuards } from '@nestjs/common';
import { RecaptchaGuard } from './recaptcha.guard';
import { AuthProfilePictureRoutes } from './auth-profile-picture.routes';

@Controller('auth')
@UseGuards(RecaptchaGuard)
export class AuthController extends AuthProfilePictureRoutes {}
